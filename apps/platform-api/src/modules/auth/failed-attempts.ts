import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { AuditWriter, type AuditEventInput } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent, staffOrUnknown } from "./auth-audit.js";
import { AuthRepository } from "./auth.repository.js";
import { IpRateLimit } from "./ip-rate-limit.js";
import { MfaTokenStore } from "./mfa-token-store.js";

/**
 * Counts failed password, 2FA and passkey attempts, the same way wherever they happen
 * (sign-in, the extra 2FA prompt, POST /auth/password; a 2FA reset confirm counts toward
 * the IP only): toward the client IP's limit (20 in 15 minutes) and, for a known
 * account, toward its lock (5, then 15 minutes). The failure's own audit row is passed in.
 */
@Injectable()
export class FailedAttempts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AuthRepository,
    private readonly ipLimit: IpRateLimit,
    private readonly mfaTokens: MfaTokenStore,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** True when the IP is over its limit. auth.rate_limited is audited once per window. */
  async isLimited(context: AuthRequestContext): Promise<boolean> {
    if (!this.ipLimit.isLimited(context.ip)) return false;
    if (this.ipLimit.firstRefusalInWindow(context.ip)) {
      await this.audit.appendAlone(authEvent("auth.rate_limited", { type: "unknown" }, context));
    }
    return true;
  }

  /** A failure that concerns no countable account: the IP's count and the audit row. */
  async countForIp(context: AuthRequestContext, event: AuditEventInput): Promise<void> {
    this.ipLimit.recordFailure(context.ip);
    await this.audit.appendAlone(event);
  }

  /**
   * A failure of a known account. The account's count, a lock it causes, the sessions the
   * lock ends and all their audit rows are saved together. When it locks the account, the
   * account's MFA tokens end too. Returns true when this failure locked the account.
   */
  async countForAccount(
    context: AuthRequestContext,
    userId: string,
    event: AuditEventInput,
  ): Promise<boolean> {
    this.ipLimit.recordFailure(context.ip);
    const now = this.clock.now();
    const { lockedNow } = await this.prisma.$transaction(async (tx) => {
      const result = await this.repository.recordFailure(tx, userId, now);
      const actor = staffOrUnknown(userId);
      await this.audit.append(tx, event);
      if (result.lockedNow) {
        await this.audit.append(
          tx,
          authEvent("auth.locked", actor, context, {
            failedLoginCount: result.failedLoginCount,
            lockedUntil: result.lockedUntil,
          }),
        );
        for (const sessionId of result.revokedSessionIds) {
          await this.audit.append(
            tx,
            authEvent("auth.session.revoked", actor, context, { sessionId, reason: "locked" }),
          );
        }
      }
      return result;
    });
    if (lockedNow) this.mfaTokens.removeForUser(userId);
    return lockedNow;
  }
}
