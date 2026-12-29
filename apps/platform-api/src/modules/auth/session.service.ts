import { isIP } from "node:net";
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

/** Why a session was ended by the system (details.reason of auth.session.revoked). */
export type RevokeReason = "reused" | "expired" | "idle" | "user_inactive";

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
    const refuse = async (reason: RevokeReason): Promise<RefreshResult> => {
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
