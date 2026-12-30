import { isIP } from "node:net";
import { z } from "zod";
import { Inject, Injectable } from "@nestjs/common";
import type { Prisma } from "../../generated/prisma/client.js";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent } from "./auth-audit.js";
import { hashToken, newRandomToken, sameHash } from "./random-token.js";

/** A session ends 12 hours after sign-in, or after 30 minutes without a refresh. */
export const SESSION_LIMITS = { maxHours: 12, idleMinutes: 30 } as const;

const USER_AGENT_MAX = 512;

export interface IssuedSession {
  readonly sessionId: string;
  readonly userId: string;
  /** <session id>.<random>. Only the hash of the random part is stored. */
  readonly refreshToken: string;
  readonly expiresAt: Date;
}

export interface ClientInfo {
  readonly ip: string;
  readonly userAgent?: string | undefined;
}

/** Why a refresh was refused. For the audit log; the browser only gets 401. */
export type RefreshRefusal =
  "invalid" | "revoked" | "reused" | "expired" | "idle" | "user_inactive";

/**
 * Why a session was ended (details.reason of auth.session.revoked): by the system, or
 * by_self when its own user ended it from their session list.
 */
/**
 * Why a session was ended, as written to auth.session.revoked. "locked" (failed attempts),
 * "disabled" (by staff management), "password_changed" and "2fa_reset" (the person's
 * other sessions, from their own account) are written where those happen.
 */
export type RevokeReason =
  | "reused"
  | "expired"
  | "idle"
  | "user_inactive"
  | "by_self"
  | "locked"
  | "disabled"
  | "password_changed"
  | "2fa_reset";

/** One of a user's own open sessions, as GET /auth/sessions shows it. Never the token. */
export interface OwnSession {
  readonly id: string;
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
  readonly expiresAt: Date;
  readonly ip: string | null;
  readonly userAgent: string | null;
  /** True for the session making the request. */
  readonly current: boolean;
}

/** What ending one of your own sessions found. */
export type EndOwnResult = "ended" | "already_ended" | "not_found";

/** How a session ends: the person signed out, or the system ended it. */
export type SessionEnd =
  | { readonly action: "auth.signed_out" }
  | { readonly action: "auth.session.revoked"; readonly reason: RevokeReason };

export type RefreshResult =
  | { readonly ok: true; readonly session: IssuedSession }
  | { readonly ok: false; readonly reason: RefreshRefusal; readonly sessionId: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Splits <session id>.<random>, or null if the token does not have that shape. */
function parseRefreshToken(token: string): { sessionId: string; secret: string } | null {
  const index = token.indexOf(".");
  if (index === -1) return null;
  const sessionId = token.slice(0, index);
  const secret = token.slice(index + 1);
  return UUID.test(sessionId) && /^[\w-]{43}$/.test(secret) ? { sessionId, secret } : null;
}

/** Staff sessions (platform_session). */
@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Opens a session inside the caller's transaction (the one that completes the sign-in). */
  async create(
    tx: Prisma.TransactionClient,
    userId: string,
    client: ClientInfo,
    now: Date,
  ): Promise<IssuedSession> {
    const secret = newRandomToken();
    const expiresAt = new Date(now.getTime() + SESSION_LIMITS.maxHours * 3_600_000);
    const session = await tx.platformSession.create({
      data: {
        platformUserId: userId,
        refreshTokenHash: hashToken(secret),
        ip: isIP(client.ip) ? client.ip : null,
        userAgent: client.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
        createdAt: now,
        lastUsedAt: now,
        expiresAt,
      },
    });
    return { sessionId: session.id, userId, refreshToken: `${session.id}.${secret}`, expiresAt };
  }

  /**
   * Swaps a refresh token for a new one on the same session. Refused (and the session
   * revoked) when the token is an old one (likely stolen), the 12 hours are up, the session
   * was idle for more than 30 minutes, or the user is no longer active; each of those is
   * audited as auth.session.revoked with the reason.
   */
  async refresh(refreshToken: string, context: AuthRequestContext): Promise<RefreshResult> {
    const now = this.clock.now();
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return { ok: false, reason: "invalid", sessionId: null };

    const session = await this.prisma.platformSession.findUnique({
      where: { id: parsed.sessionId },
      select: {
        id: true,
        platformUserId: true,
        refreshTokenHash: true,
        lastUsedAt: true,
        expiresAt: true,
        revokedAt: true,
        platformUser: { select: { status: true } },
      },
    });
    if (!session) return { ok: false, reason: "invalid", sessionId: null };
    const refuse = async (
      reason: Exclude<
        RevokeReason,
        "by_self" | "locked" | "disabled" | "password_changed" | "2fa_reset"
      >,
    ): Promise<RefreshResult> => {
      await this.end(session.id, context, { action: "auth.session.revoked", reason });
      return { ok: false, reason, sessionId: session.id };
    };
    if (session.revokedAt) return { ok: false, reason: "revoked", sessionId: session.id };

    const presented = hashToken(parsed.secret);
    if (!sameHash(presented, session.refreshTokenHash)) return refuse("reused");
    if (now >= session.expiresAt) return refuse("expired");
    if (now.getTime() - session.lastUsedAt.getTime() > SESSION_LIMITS.idleMinutes * 60_000) {
      return refuse("idle");
    }
    if (session.platformUser.status !== "active") return refuse("user_inactive");

    const secret = newRandomToken();
    // Only if the token is still the current one: of two refreshes with the same token at
    // the same moment, the second finds it already replaced and counts as reuse.
    const { count } = await this.prisma.platformSession.updateMany({
      where: { id: session.id, refreshTokenHash: session.refreshTokenHash, revokedAt: null },
      data: { refreshTokenHash: hashToken(secret), lastUsedAt: now },
    });
    if (count !== 1) return refuse("reused");
    return {
      ok: true,
      session: {
        sessionId: session.id,
        userId: session.platformUserId,
        refreshToken: `${session.id}.${secret}`,
        expiresAt: session.expiresAt,
      },
    };
  }

  /**
   * The session a refresh token belongs to, if the token is its current one. Used by
   * sign-out, which must work even after the access token has expired.
   */
  async sessionOfRefreshToken(refreshToken: string): Promise<string | null> {
    const parsed = parseRefreshToken(refreshToken);
    if (!parsed) return null;
    const session = await this.prisma.platformSession.findUnique({
      where: { id: parsed.sessionId },
      select: { refreshTokenHash: true },
    });
    return session && sameHash(hashToken(parsed.secret), session.refreshTokenHash)
      ? parsed.sessionId
      : null;
  }

  /**
   * Ends a session and audits it, together. Returns true if it was still open; a session
   * already ended is left alone and not audited again.
   */
  async end(sessionId: string, context: AuthRequestContext, how: SessionEnd): Promise<boolean> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ user_id: string }[]>`
        UPDATE "platform_session" SET "revoked_at" = ${now}::timestamptz
        WHERE "id" = ${sessionId}::uuid AND "revoked_at" IS NULL
        RETURNING "platform_user_id"::text AS "user_id"`;
      const userId = rows[0]?.user_id;
      if (!userId) return false;
      const details =
        how.action === "auth.session.revoked" ? { sessionId, reason: how.reason } : { sessionId };
      await this.audit.append(
        tx,
        authEvent(how.action, { type: "staff", userId }, context, details),
      );
      return true;
    });
  }

  /**
   * The user's open sessions, newest first: not revoked, within their 12 hours, and used in
   * the last 30 minutes (the rule the refresh applies; older ones can never be refreshed).
   */
  async listOwn(userId: string, currentSessionId: string): Promise<OwnSession[]> {
    const sessions = await this.prisma.platformSession.findMany({
      where: { platformUserId: userId, revokedAt: null, ...this.#stillUsable() },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        createdAt: true,
        lastUsedAt: true,
        expiresAt: true,
        ip: true,
        userAgent: true,
      },
    });
    return sessions.map((session) => ({ ...session, current: session.id === currentSessionId }));
  }

  /**
   * Ends one of the user's own sessions and audits it (reason by_self), together. A
   * session of someone else, an unknown id or one that is not an id at all is "not_found",
   * and nothing changes. An own session already ended is left alone and not audited again.
   */
  async endOwn(
    userId: string,
    sessionId: string,
    context: AuthRequestContext,
  ): Promise<EndOwnResult> {
    if (!z.uuid().safeParse(sessionId).success) return "not_found";
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const ended = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "platform_session" SET "revoked_at" = ${now}::timestamptz
        WHERE "id" = ${sessionId}::uuid AND "platform_user_id" = ${userId}::uuid
          AND "revoked_at" IS NULL
        RETURNING "id"::text`;
      if (ended.length === 0) {
        const own = await tx.platformSession.count({
          where: { id: sessionId, platformUserId: userId },
        });
        return own === 1 ? "already_ended" : "not_found";
      }
      await this.audit.append(tx, bySelfEvent(userId, sessionId, context));
      return "ended";
    });
  }

  /**
   * Ends every other open session of the user (open as in listOwn), with one audit row per
   * session, all together. Returns how many were ended.
   */
  async endOthers(
    userId: string,
    currentSessionId: string,
    context: AuthRequestContext,
  ): Promise<number> {
    const now = this.clock.now();
    const { lastUsedAt, expiresAt } = this.#stillUsable();
    return this.prisma.$transaction(async (tx) => {
      const ended = await tx.$queryRaw<{ id: string }[]>`
        UPDATE "platform_session" SET "revoked_at" = ${now}::timestamptz
        WHERE "platform_user_id" = ${userId}::uuid
          AND "id" <> ${currentSessionId}::uuid
          AND "revoked_at" IS NULL
          AND "expires_at" > ${expiresAt.gt}::timestamptz
          AND "last_used_at" >= ${lastUsedAt.gte}::timestamptz
        RETURNING "id"::text`;
      // Oldest first (session ids are time-ordered), so the audit rows have a fixed order.
      for (const id of ended.map((row) => row.id).sort()) {
        await this.audit.append(tx, bySelfEvent(userId, id, context));
      }
      return ended.length;
    });
  }

  /** Within the 12 hours and used in the last 30 minutes (revocation is checked apart). */
  #stillUsable() {
    const now = this.clock.now();
    return {
      expiresAt: { gt: now },
      lastUsedAt: { gte: new Date(now.getTime() - SESSION_LIMITS.idleMinutes * 60_000) },
    };
  }

  /**
   * The check on every signed-in request, in one small database read: the session belongs
   * to this user, is not revoked, its 12 hours are not up, and the user is active. Returns
   * the user's role, its permission codes as they are now and when the session last
   * confirmed a 2FA code; or null.
   */
  async findActiveStaff(sessionId: string, userId: string): Promise<ActiveStaff | null> {
    const rows = await this.prisma.$queryRaw<ActiveStaff[]>`
      SELECT r."code" AS role,
             s."mfa_verified_at" AS "mfaVerifiedAt",
             COALESCE(array_agg(p."code") FILTER (WHERE p."code" IS NOT NULL), '{}') AS permissions
      FROM "platform_session" s
      JOIN "platform_user" u ON u."id" = s."platform_user_id"
      JOIN "platform_role" r ON r."id" = u."role_id"
      LEFT JOIN "platform_role_permission" rp ON rp."role_id" = r."id"
      LEFT JOIN "platform_permission" p ON p."id" = rp."permission_id"
      WHERE s."id" = ${sessionId}::uuid
        AND s."platform_user_id" = ${userId}::uuid
        AND s."revoked_at" IS NULL
        AND s."expires_at" > ${this.clock.now()}::timestamptz
        AND u."status" = 'active'
      GROUP BY r."code", s."mfa_verified_at"`;
    return rows.length === 1 ? rows[0]! : null;
  }
}

/** A signed-in staff member's role and its permission codes, read on every request. */
export interface ActiveStaff {
  readonly role: string;
  readonly permissions: readonly string[];
  /** When the session last confirmed a 2FA code with POST /auth/mfa; null if never. */
  readonly mfaVerifiedAt: Date | null;
}

/** auth.session.revoked when a user ends one of their own sessions. */
function bySelfEvent(userId: string, sessionId: string, context: AuthRequestContext) {
  return authEvent("auth.session.revoked", { type: "staff", userId }, context, {
    sessionId,
    reason: "by_self",
  });
}
