import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { Encryption } from "../../core/crypto/encryption.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent, staffOrUnknown } from "./auth-audit.js";
import { SignInFailed, type SignInFailureReason, SignInRateLimited } from "./auth-errors.js";
import { AuthRepository, type SignInUser } from "./auth.repository.js";
import { IpRateLimit } from "./ip-rate-limit.js";
import { MfaTokenStore, passwordFingerprint } from "./mfa-token-store.js";
import { verifyPassword } from "./password.js";
import { type IssuedSession, SessionService } from "./session.service.js";
import { totpSecretContext, verifyTotp } from "./totp.js";

/** Where an attempt came from (also recorded in the audit log). */
export type AttemptContext = AuthRequestContext;

/** The reasons of the password step; the others belong to the code step (auth.mfa.failed). */
const PASSWORD_STEP_REASONS: ReadonlySet<SignInFailureReason> = new Set([
  "unknown_user",
  "wrong_password",
  "locked",
  "disabled",
  "invited",
]);

export interface SignedInUser {
  readonly id: string;
  readonly name: string;
  /** The role code: owner, operator, support or billing. */
  readonly role: string;
}

export interface SignedIn {
  readonly user: SignedInUser;
  readonly session: IssuedSession;
}

/**
 * Staff sign-in in two steps: username and password, then a 2FA code.
 * - Every failure throws SignInFailed (shown to the browser only as "Sign-in failed") and
 *   counts toward the client IP's limit; at 20 in 15 minutes the IP gets SignInRateLimited.
 * - Wrong passwords and wrong codes count together toward the account lock (5, then 15
 *   minutes). The count goes back to 0 only when the whole sign-in succeeds.
 * - Every outcome is audited: auth.sign_in.succeeded, auth.sign_in.failed (password step),
 *   auth.mfa.failed (code step), auth.locked with an auth.session.revoked per session the
 *   lock ended, and auth.rate_limited once per IP per 15 minutes. What was typed is never
 *   recorded; an unknown username leaves platform_user_id empty.
 */
@Injectable()
export class SignInService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AuthRepository,
    private readonly mfaTokens: MfaTokenStore,
    private readonly ipLimit: IpRateLimit,
    private readonly encryption: Encryption,
    private readonly sessions: SessionService,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Step 1. Returns the MFA token for the code step. */
  async checkPassword(
    username: string,
    password: string,
    context: AttemptContext,
  ): Promise<{ mfaToken: string }> {
    await this.refuseIfLimited(context);
    const now = this.clock.now();

    let user = await this.repository.findByUsername(username);
    if (user?.status === "locked" && user.lockedUntil && user.lockedUntil <= now) {
      // The lock has run out: lift it before checking the password (no audit for this).
      if (await this.repository.clearExpiredLock(user.id, now)) {
        user = await this.repository.findById(user.id);
      }
    }

    // Always one full password check, against the dummy hash when the account cannot sign
    // in, so the answer takes about the same time whatever the reason.
    const usable = user?.status === "active" ? user.passwordHash : null;
    const correct = await verifyPassword(usable, password);

    if (!user) return this.fail(context, "unknown_user", null);
    if (user.status !== "active") return this.fail(context, user.status, user.id);
    if (!correct || !user.passwordHash) return this.failAndCount(context, "wrong_password", user);

    return { mfaToken: this.mfaTokens.issue(user.id, user.passwordHash) };
  }

  /** Step 2. Uses the MFA token up, completes the sign-in and opens the session. */
  async checkCode(mfaToken: string, code: string, context: AttemptContext): Promise<SignedIn> {
    await this.refuseIfLimited(context);
    const now = this.clock.now();

    const entry = this.mfaTokens.find(mfaToken);
    if (!entry) return this.fail(context, "mfa_token_invalid", null);

    const user = await this.repository.findById(entry.userId);
    const stillValid =
      user?.status === "active" &&
      user.passwordHash !== null &&
      user.totpSecretEnc !== null &&
      passwordFingerprint(user.passwordHash) === entry.passwordFingerprint;
    if (!user || !stillValid || user.totpSecretEnc === null) {
      // Disabled, locked or password changed since step 1: the token ends here.
      this.mfaTokens.remove(mfaToken);
      const reason: SignInFailureReason =
        user && user.status !== "active" ? user.status : "mfa_token_invalid";
      return this.fail(context, reason, user?.id ?? null);
    }

    const secret = Buffer.from(
      this.encryption.decrypt(user.totpSecretEnc, totpSecretContext(user.id)),
      "base64",
    );
    const step = verifyTotp(secret, code, now, user.totpLastUsedStep);
    // A wrong code counts toward the lock but leaves the token usable.
    if (step === null) return this.failAndCount(context, "wrong_code", user);

    const session = await this.prisma.$transaction(async (tx) => {
      if (!(await this.repository.completeSignIn(tx, user.id, step, now))) return null;
      const opened = await this.sessions.create(tx, user.id, context, now);
      await this.audit.append(
        tx,
        authEvent("auth.sign_in.succeeded", staffOrUnknown(user.id), context, {
          sessionId: opened.sessionId,
        }),
      );
      return opened;
    });
    if (!session) return this.failAndCount(context, "wrong_code", user);

    this.mfaTokens.remove(mfaToken);
    return { user: { id: user.id, name: user.name, role: user.roleCode }, session };
  }

  private async refuseIfLimited(context: AttemptContext): Promise<void> {
    if (!this.ipLimit.isLimited(context.ip)) return;
    if (this.ipLimit.firstRefusalInWindow(context.ip)) {
      await this.audit.appendAlone(authEvent("auth.rate_limited", { type: "unknown" }, context));
    }
    throw new SignInRateLimited();
  }

  /** Counts the failure for the IP, audits it and throws. */
  private async fail(
    context: AttemptContext,
    reason: SignInFailureReason,
    userId: string | null,
  ): Promise<never> {
    this.ipLimit.recordFailure(context.ip);
    await this.audit.appendAlone(failureEvent(context, reason, userId));
    throw new SignInFailed(reason, userId);
  }

  /**
   * Counts the failure for the IP and the account, audits it and throws. The count, a lock
   * it causes, the sessions the lock ends and their audit rows are saved together. When
   * this failure locks the account, its MFA tokens end too ("used up by a lockout").
   */
  private async failAndCount(
    context: AttemptContext,
    reason: SignInFailureReason,
    user: SignInUser,
  ): Promise<never> {
    this.ipLimit.recordFailure(context.ip);
    const now = this.clock.now();
    const { lockedNow } = await this.prisma.$transaction(async (tx) => {
      const result = await this.repository.recordFailure(tx, user.id, now);
      const actor = staffOrUnknown(user.id);
      await this.audit.append(tx, failureEvent(context, reason, user.id));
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
    if (lockedNow) this.mfaTokens.removeForUser(user.id);
    throw new SignInFailed(reason, user.id, lockedNow);
  }
}

/** auth.sign_in.failed for the password step, auth.mfa.failed for the code step. */
function failureEvent(context: AttemptContext, reason: SignInFailureReason, userId: string | null) {
  const action = PASSWORD_STEP_REASONS.has(reason) ? "auth.sign_in.failed" : "auth.mfa.failed";
  return authEvent(action, staffOrUnknown(userId), context, { reason });
}
