import { Injectable } from "@nestjs/common";
import type { Prisma } from "../../generated/prisma/client.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { requiresMfa } from "../permissions/authorize.js";

/** Failed attempts (password and code together) before the account is locked, and for how long. */
export const LOCKOUT = { maxFailures: 5, minutes: 15 } as const;

/** What sign-in needs to know about a staff member. */
export interface SignInUser {
  readonly id: string;
  readonly name: string;
  readonly status: "invited" | "active" | "locked" | "disabled";
  readonly passwordHash: string | null;
  readonly totpSecretEnc: string | null;
  readonly totpLastUsedStep: bigint | null;
  readonly lockedUntil: Date | null;
  readonly failedLoginCount: number;
  readonly roleCode: string;
}

export interface FailureResult {
  readonly failedLoginCount: number;
  /** True when this failure locked the account. */
  readonly lockedNow: boolean;
  /** When the lock ends; null unless lockedNow. */
  readonly lockedUntil: Date | null;
  /** The sessions the lock ended. */
  readonly revokedSessionIds: string[];
}

const SIGN_IN_SELECT = {
  id: true,
  name: true,
  status: true,
  passwordHash: true,
  totpSecretEnc: true,
  totpLastUsedStep: true,
  lockedUntil: true,
  failedLoginCount: true,
  role: { select: { code: true } },
} as const;

type Row = Prisma.PlatformUserGetPayload<{ select: typeof SIGN_IN_SELECT }>;

function toUser(row: Row | null): SignInUser | null {
  if (!row) return null;
  const { role, ...rest } = row;
  return { ...rest, roleCode: role.code };
}

/** The database side of sign-in. */
@Injectable()
export class AuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Usernames are compared without regard to case (citext). */
  async findByUsername(username: string): Promise<SignInUser | null> {
    return toUser(
      await this.prisma.platformUser.findUnique({ where: { username }, select: SIGN_IN_SELECT }),
    );
  }

  async findById(id: string): Promise<SignInUser | null> {
    return toUser(
      await this.prisma.platformUser.findUnique({ where: { id }, select: SIGN_IN_SELECT }),
    );
  }

  /**
   * Lifts a lock whose time has passed: status active, count 0. Returns true if it did.
   * Only a lock that is still in place and has expired is touched.
   */
  async clearExpiredLock(userId: string, now: Date): Promise<boolean> {
    const { count } = await this.prisma.platformUser.updateMany({
      where: { id: userId, status: "locked", lockedUntil: { lte: now } },
      data: { status: "active", failedLoginCount: 0, lockedUntil: null },
    });
    return count === 1;
  }

  /**
   * Counts one failed attempt in a single statement, so attempts at the same moment are all
   * counted. At the 5th the account is locked for 15 minutes and all its sessions are
   * revoked, inside the caller's transaction (which also writes the audit rows). Only an
   * active account is counted.
   */
  async recordFailure(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<FailureResult> {
    const lockedUntil = new Date(now.getTime() + LOCKOUT.minutes * 60_000);
    const rows = await tx.$queryRaw<{ failed_login_count: number; status: string }[]>`
      UPDATE "platform_user" SET
        "failed_login_count" = "failed_login_count" + 1,
        "status" = CASE WHEN "failed_login_count" + 1 >= ${LOCKOUT.maxFailures}::int
          THEN 'locked'::"platform_user_status" ELSE "status" END,
        "locked_until" = CASE WHEN "failed_login_count" + 1 >= ${LOCKOUT.maxFailures}::int
          THEN ${lockedUntil}::timestamptz ELSE "locked_until" END,
        "updated_at" = ${now}::timestamptz
      WHERE "id" = ${userId}::uuid AND "status" = 'active'
      RETURNING "failed_login_count", "status"::text AS "status"`;
    const row = rows[0];
    if (!row) {
      return { failedLoginCount: 0, lockedNow: false, lockedUntil: null, revokedSessionIds: [] };
    }
    const lockedNow = row.status === "locked";
    return {
      failedLoginCount: row.failed_login_count,
      lockedNow,
      lockedUntil: lockedNow ? lockedUntil : null,
      revokedSessionIds: lockedNow ? await this.revokeSessions(tx, userId, now) : [],
    };
  }

  /** Ends every open session of a user. Returns the ids of the sessions ended. */
  async revokeSessions(tx: Prisma.TransactionClient, userId: string, now: Date): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "platform_session" SET "revoked_at" = ${now}::timestamptz
      WHERE "platform_user_id" = ${userId}::uuid AND "revoked_at" IS NULL
      RETURNING "id"::text AS "id"`;
    return rows.map((row) => row.id);
  }

  /** Ends every open session of a user except one (the one making the request). */
  async revokeOtherSessions(
    tx: Prisma.TransactionClient,
    userId: string,
    keepSessionId: string,
    now: Date,
  ): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "platform_session" SET "revoked_at" = ${now}::timestamptz
      WHERE "platform_user_id" = ${userId}::uuid AND "revoked_at" IS NULL
        AND "id" <> ${keepSessionId}::uuid
      RETURNING "id"::text AS "id"`;
    // Oldest first (session ids are time-ordered), so the audit rows have a fixed order.
    return rows.map((row) => row.id).sort();
  }

  /**
   * Records a completed sign-in inside the caller's transaction: count back to 0, the
   * code's time-step saved, last_login_at set. Returns false if the step is not newer than
   * the one saved (the same code used twice at the same moment) or the user is no longer
   * active; the caller then refuses the sign-in.
   */
  async completeSignIn(
    tx: Prisma.TransactionClient,
    userId: string,
    step: bigint,
    now: Date,
  ): Promise<boolean> {
    const { count } = await tx.platformUser.updateMany({
      where: {
        id: userId,
        status: "active",
        OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: step } }],
      },
      data: { failedLoginCount: 0, totpLastUsedStep: step, lastLoginAt: now, lockedUntil: null },
    });
    return count === 1;
  }

  /**
   * A 2FA code confirmed while signed in (POST /auth/mfa): saves its time-step so it cannot
   * be used again, and stamps the session. Does not reset the failed-attempt count; only a
   * full sign-in does. Returns false, changing nothing, if the step was already used or the
   * session or user is no longer active.
   */
  async confirmMfa(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    step: bigint,
    now: Date,
  ): Promise<boolean> {
    const used = await tx.platformUser.updateMany({
      where: {
        id: userId,
        status: "active",
        OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: step } }],
      },
      data: { totpLastUsedStep: step },
    });
    if (used.count !== 1) return false;
    const stamped = await tx.platformSession.updateMany({
      where: { id: sessionId, platformUserId: userId, revokedAt: null },
      data: { mfaVerifiedAt: now },
    });
    return stamped.count === 1;
  }

  /**
   * Records a sign-in completed with a passkey, inside the caller's transaction: count back
   * to 0, last_login_at set, lock cleared. False if the user is no longer active.
   */
  async completePasskeySignIn(
    tx: Prisma.TransactionClient,
    userId: string,
    now: Date,
  ): Promise<boolean> {
    const { count } = await tx.platformUser.updateMany({
      where: { id: userId, status: "active" },
      data: { failedLoginCount: 0, lastLoginAt: now, lockedUntil: null },
    });
    return count === 1;
  }

  /**
   * Stamps the session after a passkey confirmed the extra 2FA prompt. Like confirmMfa, it
   * does not reset the failed-attempt count. False if the user or session is no longer active.
   */
  async stampMfa(
    tx: Prisma.TransactionClient,
    userId: string,
    sessionId: string,
    now: Date,
  ): Promise<boolean> {
    const active = await tx.platformUser.count({ where: { id: userId, status: "active" } });
    if (active !== 1) return false;
    const stamped = await tx.platformSession.updateMany({
      where: { id: sessionId, platformUserId: userId, revokedAt: null },
      data: { mfaVerifiedAt: now },
    });
    return stamped.count === 1;
  }
}

/** What /auth/me returns. */
export interface StaffProfile {
  readonly id: string;
  readonly name: string;
  readonly username: string;
  readonly role: string;
  /** The role's permission codes, sorted, each with whether its actions need the extra 2FA prompt. */
  readonly permissions: { readonly code: string; readonly requiresMfa: boolean }[];
}

/** Reads a staff member's profile and the permission codes of their role. */
export async function findProfile(
  prisma: PrismaService,
  userId: string,
): Promise<StaffProfile | null> {
  const user = await prisma.platformUser.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      username: true,
      role: {
        select: { code: true, permissions: { select: { permission: { select: { code: true } } } } },
      },
    },
  });
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    username: user.username,
    role: user.role.code,
    permissions: user.role.permissions
      .map((p) => p.permission.code)
      .sort()
      .map((code) => ({ code, requiresMfa: requiresMfa(code) })),
  };
}
