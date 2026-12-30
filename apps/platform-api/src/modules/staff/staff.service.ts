import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AuditWriter } from "../audit/audit-writer.js";
import type { AuditDetails } from "../audit/redact-details.js";
import { type AuthRequestContext, requestEvent } from "../auth/auth-audit.js";
import { AuthRepository } from "../auth/auth.repository.js";
import { OWNER_LOCK_SQL } from "../auth/create-owner-command.js";
import type { StaffPrincipal } from "../auth/current-staff.js";
import { inviteStaff, renewInvite, revokeOpenInvites, setupLink } from "../auth/invites.js";
import { MfaTokenStore } from "../auth/mfa-token-store.js";
import { PasskeyChallengeStore } from "../auth/passkeys/passkey-challenge-store.js";
import type { PlatformRole } from "../permissions/permission-codes.js";
import type { InviteBody, InviteResponse, UpdateBody, UpdateResponse } from "./staff.schemas.js";

/** The audit actions of this module. */
export type StaffAuditAction =
  | "staff.invited"
  | "staff.invite_renewed"
  | "staff.updated"
  | "staff.role_changed"
  | "staff.disabled"
  | "staff.enabled"
  | "staff.unlocked";

/** Why a staff change was refused. Each becomes a 409 with this code. */
export type StaffRefusal =
  /** The username belongs to another staff member. */
  | "username_taken"
  /** The email belongs to a staff member who is no longer invited. */
  | "email_taken"
  /** The person is not invited, so there is no link to renew. */
  | "not_invited"
  /** The role holds a permission the person making the change doesn't hold. */
  | "permission_ceiling"
  /** Nobody changes their own role. */
  | "own_role"
  /** Nobody disables themselves. */
  | "own_account"
  /** The change would leave no active (or locked) owner. */
  | "last_owner";

export const STAFF_MESSAGES: Record<StaffRefusal | "notFound", string> = {
  username_taken: "That username is already used by a staff member",
  email_taken: "That email is already used by a staff member",
  not_invited: "This staff member is not invited, so there is no link to renew",
  permission_ceiling: "That role has permissions you don't hold",
  own_role: "You can't change your own role",
  own_account: "You can't disable yourself",
  last_owner: "This is the last active owner, so the change would leave nobody in charge",
  notFound: "Staff member not found",
};

export type StaffResult<T> = { ok: true; value: T } | { ok: false; refusal: StaffRefusal };

/** The answer of a change that returns nothing: done (or nothing to do), refused, or unknown id. */
export type StaffChange = StaffResult<"changed" | "unchanged"> | null;

/** Owners in these statuses count as active owners: a locked owner is still in charge. */
const IN_CHARGE = ["active", "locked"] as const;

export interface StaffSummary {
  readonly id: string;
  readonly username: string;
  readonly name: string;
  readonly email: string;
  readonly role: PlatformRole;
  readonly status: "invited" | "active" | "locked" | "disabled";
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
}

export interface StaffDetail extends StaffSummary {
  readonly lockedUntil: string | null;
  readonly passkeyCount: number;
  readonly openInvite: { readonly expiresAt: string } | null;
}

const SUMMARY_SELECT = {
  id: true,
  username: true,
  name: true,
  email: true,
  status: true,
  lastLoginAt: true,
  createdAt: true,
  role: { select: { code: true } },
} as const;

type SummaryRow = Prisma.PlatformUserGetPayload<{ select: typeof SUMMARY_SELECT }>;

function summaryOf(row: SummaryRow): StaffSummary {
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    email: row.email,
    role: row.role.code as PlatformRole,
    status: row.status,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Staff ids are UUIDs; anything else can't match one, so it is simply not found. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Tx = Prisma.TransactionClient;

/**
 * Platform staff (see README.md): the list, one person, and invites. An invite creates the
 * person as invited and returns a setup link once; the person finishes with the same setup
 * link flow as the first owner (/auth/setup/{token}). The link is never stored or audited,
 * only its hash is kept.
 */
@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
    private readonly auth: AuthRepository,
    private readonly mfaTokens: MfaTokenStore,
    private readonly passkeyChallenges: PasskeyChallengeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
  ) {}

  /** Everyone, including invited and disabled people, oldest first. */
  async list(): Promise<StaffSummary[]> {
    const rows = await this.prisma.platformUser.findMany({
      select: SUMMARY_SELECT,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(summaryOf);
  }

  /** One person, or null when the id is unknown. */
  async detail(id: string): Promise<StaffDetail | null> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    const row = await this.prisma.platformUser.findUnique({
      where: { id },
      select: { ...SUMMARY_SELECT, lockedUntil: true, _count: { select: { passkeys: true } } },
    });
    if (!row) return null;
    const invite =
      row.status === "invited"
        ? await this.prisma.platformInvite.findFirst({
            where: { email: row.email, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
            orderBy: { expiresAt: "desc" },
            select: { expiresAt: true },
          })
        : null;
    return {
      ...summaryOf(row),
      lockedUntil: row.lockedUntil?.toISOString() ?? null,
      passkeyCount: row._count.passkeys,
      openInvite: invite ? { expiresAt: invite.expiresAt.toISOString() } : null,
    };
  }

  /**
   * Invites a new staff member, or gives a new link to someone still invited with this
   * email (their username, name and role are replaced, and the old link stops working).
   * Refused when the email belongs to someone no longer invited, the username to someone
   * else, or the role holds a permission the actor doesn't hold.
   */
  async invite(
    actor: StaffPrincipal,
    body: InviteBody,
    context: AuthRequestContext,
  ): Promise<StaffResult<InviteResponse>> {
    const now = this.clock.now();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const role = await this.#roleWithinCeiling(tx, actor, body.role);
        if (!role) return { ok: false, refusal: "permission_ceiling" };

        const byEmail = await tx.platformUser.findUnique({
          where: { email: body.email },
          select: {
            id: true,
            email: true,
            username: true,
            name: true,
            status: true,
            role: { select: { code: true } },
          },
        });
        if (byEmail && byEmail.status !== "invited") return { ok: false, refusal: "email_taken" };
        const byUsername = await tx.platformUser.findUnique({
          where: { username: body.username },
          select: { id: true },
        });
        if (byUsername && byUsername.id !== byEmail?.id) {
          return { ok: false, refusal: "username_taken" };
        }

        if (!byEmail) {
          const created = await inviteStaff(
            tx,
            { ...body, roleId: role.id, invitedById: actor.userId },
            now,
          );
          await this.audit.append(
            tx,
            this.#event("staff.invited", actor, context, {
              userId: created.userId,
              inviteId: created.inviteId,
              email: body.email,
              username: body.username,
              role: body.role,
            }),
          );
          return { ok: true, value: this.#answer(created.userId, created, false) };
        }

        // Still invited: replace what changed, then a new link. The stored email is kept
        // as it is (the same address, maybe typed in another letter case).
        const changes: Record<string, { from: string; to: string }> = {};
        if (byEmail.username !== body.username) {
          changes.username = { from: byEmail.username, to: body.username };
        }
        if (byEmail.name !== body.name) changes.name = { from: byEmail.name, to: body.name };
        if (byEmail.role.code !== body.role) {
          changes.role = { from: byEmail.role.code, to: body.role };
        }
        await tx.platformUser.update({
          where: { id: byEmail.id },
          data: { username: body.username, name: body.name, roleId: role.id, updatedAt: now },
        });
        const renewed = await renewInvite(
          tx,
          { userId: byEmail.id, email: byEmail.email, roleId: role.id, invitedById: actor.userId },
          now,
        );
        await this.audit.append(
          tx,
          this.#event("staff.invite_renewed", actor, context, {
            userId: byEmail.id,
            inviteId: renewed.inviteId,
            email: byEmail.email,
            role: body.role,
            revokedInvites: renewed.revokedInvites,
            changes,
          }),
        );
        return { ok: true, value: this.#answer(byEmail.id, renewed, true) };
      });
    } catch (error) {
      // Someone else took the email or username at the same moment.
      if (isUniqueViolation(error)) {
        const emailTaken = await this.prisma.platformUser.count({ where: { email: body.email } });
        return { ok: false, refusal: emailTaken > 0 ? "email_taken" : "username_taken" };
      }
      throw error;
    }
  }

  /**
   * A new setup link for someone still invited; the old one stops working. Null when the id
   * is unknown. The actor must hold every permission of the person's role.
   */
  async renewLink(
    actor: StaffPrincipal,
    id: string,
    context: AuthRequestContext,
  ): Promise<StaffResult<InviteResponse> | null> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.platformUser.findUnique({
        where: { id },
        select: { id: true, email: true, status: true, role: { select: { code: true } } },
      });
      if (!user) return null;
      const role = await this.#roleWithinCeiling(tx, actor, user.role.code as PlatformRole);
      if (!role) return { ok: false, refusal: "permission_ceiling" } as const;
      if (user.status !== "invited") return { ok: false, refusal: "not_invited" } as const;
      const renewed = await renewInvite(
        tx,
        { userId: user.id, email: user.email, roleId: role.id, invitedById: actor.userId },
        now,
      );
      await this.audit.append(
        tx,
        this.#event("staff.invite_renewed", actor, context, {
          userId: user.id,
          inviteId: renewed.inviteId,
          email: user.email,
          role: user.role.code,
          revokedInvites: renewed.revokedInvites,
          changes: {},
        }),
      );
      return { ok: true, value: this.#answer(user.id, renewed, true) } as const;
    });
  }

  /**
   * Changes a person's name and/or email. When the email of someone still invited changes,
   * their open link stops working and a new one (for the new email) is returned once.
   * Nothing is audited when nothing changes.
   */
  async update(
    actor: StaffPrincipal,
    id: string,
    body: UpdateBody,
    context: AuthRequestContext,
  ): Promise<StaffResult<UpdateResponse> | null> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    let result: StaffResult<string | null> | null;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const user = await tx.platformUser.findUnique({
          where: { id },
          select: { id: true, name: true, email: true, status: true, roleId: true },
        });
        if (!user) return null;
        const changes: Record<string, { from: string; to: string }> = {};
        if (body.name !== undefined && body.name !== user.name) {
          changes.name = { from: user.name, to: body.name };
        }
        // citext: the same address in another letter case is saved as typed, but is not a
        // new address, so it needs no new link.
        if (body.email !== undefined && body.email !== user.email) {
          const other = await tx.platformUser.findUnique({
            where: { email: body.email },
            select: { id: true },
          });
          if (other && other.id !== user.id) return { ok: false, refusal: "email_taken" } as const;
          changes.email = { from: user.email, to: body.email };
        }
        if (Object.keys(changes).length === 0) return { ok: true, value: null } as const;

        await tx.platformUser.update({
          where: { id },
          data: { name: body.name ?? user.name, email: body.email ?? user.email, updatedAt: now },
        });
        let link: string | null = null;
        const inviteDetails: AuditDetails = {};
        const newAddress =
          changes.email !== undefined &&
          changes.email.to.toLowerCase() !== changes.email.from.toLowerCase();
        if (changes.email && newAddress && user.status === "invited") {
          // The setup link finds the person by the invite's email, so the old link is ended
          // and a new one is made for the new address.
          const ended = await revokeOpenInvites(tx, user.email, now);
          const renewed = await renewInvite(
            tx,
            { userId: id, email: changes.email.to, roleId: user.roleId, invitedById: actor.userId },
            now,
          );
          link = setupLink(this.config.ADMIN_APP_ORIGIN, renewed.token);
          Object.assign(inviteDetails, {
            inviteId: renewed.inviteId,
            revokedInvites: ended + renewed.revokedInvites,
          });
        }
        await this.audit.append(
          tx,
          this.#event("staff.updated", actor, context, { userId: id, changes, ...inviteDetails }),
        );
        return { ok: true, value: link } as const;
      });
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, refusal: "email_taken" };
      throw error;
    }
    if (!result) return null;
    if (!result.ok) return result;
    const staff = await this.detail(id);
    if (!staff) return null;
    return { ok: true, value: { staff, link: result.value } };
  }

  /**
   * Moves a person to another role. Refused for your own role, for a role with permissions
   * you don't hold, and for the last active owner. The new permissions apply from the
   * person's next request.
   */
  async changeRole(
    actor: StaffPrincipal,
    id: string,
    role: PlatformRole,
    context: AuthRequestContext,
  ): Promise<StaffChange> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(OWNER_LOCK_SQL);
      const user = await tx.platformUser.findUnique({
        where: { id },
        select: { id: true, email: true, status: true, role: { select: { code: true } } },
      });
      if (!user) return null;
      if (id === actor.userId) return { ok: false, refusal: "own_role" } as const;
      const target = await this.#roleWithinCeiling(tx, actor, role);
      if (!target) return { ok: false, refusal: "permission_ceiling" } as const;
      if (user.role.code === role) return { ok: true, value: "unchanged" } as const;
      if (user.role.code === "owner" && (await this.#isLastOwnerInCharge(tx, user))) {
        return { ok: false, refusal: "last_owner" } as const;
      }
      await tx.platformUser.update({ where: { id }, data: { roleId: target.id, updatedAt: now } });
      // Keeps an open invite in step, so it always shows the role the person will have.
      await tx.platformInvite.updateMany({
        where: { email: user.email, acceptedAt: null, revokedAt: null },
        data: { roleId: target.id },
      });
      await this.audit.append(
        tx,
        this.#event("staff.role_changed", actor, context, {
          userId: id,
          from: user.role.code,
          to: role,
        }),
      );
      return { ok: true, value: "changed" } as const;
    });
  }

  /**
   * Turns a person off: every session ends at once (each audited with reason "disabled"),
   * as do their sign-in step tokens, passkey challenges and any open invite. For someone still invited, an
   * unfinished password and 2FA are cleared too, so enabling them later means a new link.
   * Refused for yourself and for the last active owner.
   */
  async disable(
    actor: StaffPrincipal,
    id: string,
    context: AuthRequestContext,
  ): Promise<StaffChange> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(OWNER_LOCK_SQL);
      const user = await tx.platformUser.findUnique({
        where: { id },
        select: { id: true, email: true, status: true, role: { select: { code: true } } },
      });
      if (!user) return null;
      if (id === actor.userId) return { ok: false, refusal: "own_account" } as const;
      if (user.status === "disabled") return { ok: true, value: "unchanged" } as const;
      if (user.role.code === "owner" && (await this.#isLastOwnerInCharge(tx, user))) {
        return { ok: false, refusal: "last_owner" } as const;
      }
      const wasInvited = user.status === "invited";
      await tx.platformUser.update({
        where: { id },
        data: {
          status: "disabled",
          ...(wasInvited && { passwordHash: null, totpSecretEnc: null, totpLastUsedStep: null }),
          updatedAt: now,
        },
      });
      const sessionIds = await this.auth.revokeSessions(tx, id, now);
      const revokedInvites = await revokeOpenInvites(tx, user.email, now);
      const actorRef = { type: "staff", userId: actor.userId } as const;
      for (const sessionId of sessionIds) {
        await this.audit.append(
          tx,
          requestEvent("auth.session.revoked", actorRef, context, {
            sessionId,
            reason: "disabled",
          }),
        );
      }
      await this.audit.append(
        tx,
        this.#event("staff.disabled", actor, context, {
          userId: id,
          fromStatus: user.status,
          revokedSessions: sessionIds.length,
          revokedInvites,
        }),
      );
      return { ok: true, value: "changed" } as const;
    });
    if (result?.ok && result.value === "changed") {
      this.mfaTokens.removeForUser(id);
      this.passkeyChallenges.removeForUser(id);
    }
    return result;
  }

  /**
   * Turns a disabled person back on: invited if they never finished setup (they need a new
   * link), otherwise active. Any lock and the failure count are cleared. Ended sessions
   * are not restored.
   */
  async enable(
    actor: StaffPrincipal,
    id: string,
    context: AuthRequestContext,
  ): Promise<StaffChange> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.platformUser.findUnique({
        where: { id },
        select: { status: true, passwordHash: true, totpSecretEnc: true },
      });
      if (!user) return null;
      if (user.status !== "disabled") return { ok: true, value: "unchanged" } as const;
      const finishedSetup = user.passwordHash !== null && user.totpSecretEnc !== null;
      const toStatus = finishedSetup ? "active" : "invited";
      await tx.platformUser.update({
        where: { id },
        data: { status: toStatus, lockedUntil: null, failedLoginCount: 0, updatedAt: now },
      });
      await this.audit.append(
        tx,
        this.#event("staff.enabled", actor, context, { userId: id, toStatus }),
      );
      return { ok: true, value: "changed" } as const;
    });
  }

  /** Lifts a lock now instead of after 15 minutes, and clears the failure count. */
  async unlock(
    actor: StaffPrincipal,
    id: string,
    context: AuthRequestContext,
  ): Promise<StaffChange> {
    if (!UUID.test(id)) return null;
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.platformUser.findUnique({
        where: { id },
        select: { status: true, lockedUntil: true },
      });
      if (!user) return null;
      if (user.status !== "locked") return { ok: true, value: "unchanged" } as const;
      await tx.platformUser.update({
        where: { id },
        data: { status: "active", lockedUntil: null, failedLoginCount: 0, updatedAt: now },
      });
      await this.audit.append(
        tx,
        this.#event("staff.unlocked", actor, context, {
          userId: id,
          lockedUntil: user.lockedUntil?.toISOString() ?? null,
        }),
      );
      return { ok: true, value: "changed" } as const;
    });
  }

  /**
   * True when this owner is active or locked and no other owner is. Call it after taking
   * OWNER_LOCK_SQL, so two changes at the same moment can't both pass.
   */
  async #isLastOwnerInCharge(tx: Tx, user: { id: string; status: string }): Promise<boolean> {
    if (!(IN_CHARGE as readonly string[]).includes(user.status)) return false;
    const others = await tx.platformUser.count({
      where: {
        id: { not: user.id },
        role: { code: "owner" },
        status: { in: [...IN_CHARGE] },
      },
    });
    return others === 0;
  }

  /**
   * The role, if every permission it holds is one the actor holds too; otherwise null. Read
   * from the database, like the actor's own permissions.
   */
  async #roleWithinCeiling(
    tx: Tx,
    actor: StaffPrincipal,
    code: PlatformRole,
  ): Promise<{ id: string } | null> {
    const role = await tx.platformRole.findUniqueOrThrow({
      where: { code },
      select: { id: true, permissions: { select: { permission: { select: { code: true } } } } },
    });
    const withinCeiling = role.permissions.every((p) => actor.permissions.has(p.permission.code));
    return withinCeiling ? { id: role.id } : null;
  }

  #answer(
    userId: string,
    invite: { token: string; expiresAt: Date },
    renewed: boolean,
  ): InviteResponse {
    return {
      userId,
      link: setupLink(this.config.ADMIN_APP_ORIGIN, invite.token),
      expiresAt: invite.expiresAt.toISOString(),
      renewed,
    };
  }

  #event(
    action: StaffAuditAction,
    actor: StaffPrincipal,
    context: AuthRequestContext,
    details: AuditDetails,
  ) {
    return requestEvent(action, { type: "staff", userId: actor.userId }, context, details);
  }
}

/** Prisma's "unique constraint failed" error. */
function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}
