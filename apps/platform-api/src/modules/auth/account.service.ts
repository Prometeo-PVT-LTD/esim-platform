import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { Encryption } from "../../core/crypto/encryption.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent } from "./auth-audit.js";
import { AuthRepository } from "./auth.repository.js";
import type { ChangePasswordBody } from "./auth.schemas.js";
import type { StaffPrincipal } from "./current-staff.js";
import { FailedAttempts } from "./failed-attempts.js";
import { MfaTokenStore } from "./mfa-token-store.js";
import { PasskeyChallengeStore } from "./passkeys/passkey-challenge-store.js";
import { hashPassword, passwordRuleProblem, verifyPassword } from "./password.js";
import { PENDING_TOTP_MINUTES, PendingTotpStore } from "./pending-totp-store.js";
import type { RevokeReason } from "./session.service.js";
import { newTotpSecret, otpauthUri, totpSecretContext, verifyTotp } from "./totp.js";

/** Why a request about your own account was refused. */
export type AccountRefusal =
  /** The current password is wrong. 400. */
  | "wrong_password"
  /** The new password breaks the 12 to 128 character rule. 400. */
  | "password_rule"
  /** The code is not one from the new secret. 400. */
  | "wrong_code"
  /** No reset started by this session in the last 5 minutes. 409. */
  | "no_pending_reset"
  /** Too many failed attempts from this address. 429. */
  | "too_many_attempts"
  /** The account is no longer usable (disabled or locked meanwhile). 401. */
  | "not_signed_in";

export const ACCOUNT_MESSAGES: Record<Exclude<AccountRefusal, "password_rule">, string> = {
  wrong_password: "The current password is not correct",
  wrong_code: "The code is not correct",
  no_pending_reset: "Start the 2FA reset again; the new secret has expired or was never started",
  too_many_attempts: "Too many failed attempts. Try again in 15 minutes.",
  not_signed_in: "Not signed in",
};

export type AccountResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: AccountRefusal; readonly message: string };

const refuse = <T>(refusal: Exclude<AccountRefusal, "password_rule">): AccountResult<T> => ({
  ok: false,
  refusal,
  message: ACCOUNT_MESSAGES[refusal],
});

/**
 * A signed-in staff member's own password and 2FA app. Both need a 2FA code confirmed in
 * the last 5 minutes (the routes' permissions are marked MFA). Either change ends the
 * person's other sessions and cancels their open sign-in step tokens and passkey
 * challenges; the session making the request stays signed in.
 */
@Injectable()
export class AccountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AuthRepository,
    private readonly encryption: Encryption,
    private readonly attempts: FailedAttempts,
    private readonly mfaTokens: MfaTokenStore,
    private readonly passkeyChallenges: PasskeyChallengeStore,
    private readonly pending: PendingTotpStore,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Changes the password. The current one is always fully checked; a wrong one counts
   * toward the client IP's limit and the account lock (audited as
   * auth.password.change_failed). Then the 12 to 128 character rule. Audited as
   * auth.password.changed.
   */
  async changePassword(
    staff: StaffPrincipal,
    body: ChangePasswordBody,
    context: AuthRequestContext,
  ): Promise<AccountResult<void>> {
    if (await this.attempts.isLimited(context)) return refuse("too_many_attempts");
    const user = await this.repository.findById(staff.userId);
    if (user?.status !== "active" || user.passwordHash === null) return refuse("not_signed_in");

    if (!(await verifyPassword(user.passwordHash, body.currentPassword))) {
      await this.attempts.countForAccount(
        context,
        user.id,
        authEvent("auth.password.change_failed", actorOf(staff), context, {
          sessionId: staff.sessionId,
          reason: "wrong_password",
        }),
      );
      return refuse("wrong_password");
    }
    const problem = passwordRuleProblem(body.newPassword);
    if (problem) return { ok: false, refusal: "password_rule", message: problem };

    const newHash = await hashPassword(body.newPassword);
    const now = this.clock.now();
    const changed = await this.prisma.$transaction(async (tx) => {
      // Only if nothing changed meanwhile (another password change, a disable, a lock).
      const { count } = await tx.platformUser.updateMany({
        where: { id: user.id, status: "active", passwordHash: user.passwordHash },
        data: { passwordHash: newHash, updatedAt: now },
      });
      if (count !== 1) return false;
      const revoked = await this.#endOtherSessions(tx, staff, context, "password_changed", now);
      await this.audit.append(
        tx,
        authEvent("auth.password.changed", actorOf(staff), context, {
          sessionId: staff.sessionId,
          revokedSessions: revoked,
        }),
      );
      return true;
    });
    if (!changed) return refuse("not_signed_in");
    this.#cancelOpenSteps(user.id);
    return { ok: true, value: undefined };
  }

  /**
   * Starts a 2FA reset: a new secret, returned once as an otpauth:// address. It waits,
   * encrypted, for 5 minutes for a code from it (confirmReset), from this session only.
   * The current secret keeps working until then. Starting again replaces it.
   */
  async startReset(
    staff: StaffPrincipal,
  ): Promise<AccountResult<{ otpauthUri: string; expiresAt: Date }>> {
    const user = await this.prisma.platformUser.findFirst({
      where: { id: staff.userId, status: "active" },
      select: { username: true },
    });
    if (!user) return refuse("not_signed_in");
    const secret = newTotpSecret();
    this.pending.put(
      staff.userId,
      staff.sessionId,
      this.encryption.encrypt(secret.toString("base64"), totpSecretContext(staff.userId)),
    );
    return {
      ok: true,
      value: {
        otpauthUri: otpauthUri(secret, user.username),
        expiresAt: new Date(this.clock.now().getTime() + PENDING_TOTP_MINUTES * 60_000),
      },
    };
  }

  /**
   * Swaps the new secret in, after a valid code from it. A wrong code counts toward the
   * client IP's limit only (not the account lock) and is audited as auth.mfa.failed with
   * purpose 2fa_reset; the new secret keeps waiting. Audited as auth.2fa.reset.
   */
  async confirmReset(
    staff: StaffPrincipal,
    code: string,
    context: AuthRequestContext,
  ): Promise<AccountResult<void>> {
    if (await this.attempts.isLimited(context)) return refuse("too_many_attempts");
    const secretEnc = this.pending.find(staff.userId, staff.sessionId);
    if (!secretEnc) return refuse("no_pending_reset");

    const now = this.clock.now();
    const secret = Buffer.from(
      this.encryption.decrypt(secretEnc, totpSecretContext(staff.userId)),
      "base64",
    );
    const step = verifyTotp(secret, code, now, null);
    if (step === null) {
      await this.attempts.countForIp(
        context,
        authEvent("auth.mfa.failed", actorOf(staff), context, {
          reason: "wrong_code",
          purpose: "2fa_reset",
        }),
      );
      return refuse("wrong_code");
    }

    const changed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.platformUser.updateMany({
        where: { id: staff.userId, status: "active" },
        data: { totpSecretEnc: secretEnc, totpLastUsedStep: step, updatedAt: now },
      });
      if (count !== 1) return false;
      const revoked = await this.#endOtherSessions(tx, staff, context, "2fa_reset", now);
      await this.audit.append(
        tx,
        authEvent("auth.2fa.reset", actorOf(staff), context, {
          sessionId: staff.sessionId,
          revokedSessions: revoked,
        }),
      );
      return true;
    });
    this.pending.remove(staff.userId, secretEnc);
    if (!changed) return refuse("not_signed_in");
    this.#cancelOpenSteps(staff.userId);
    return { ok: true, value: undefined };
  }

  /** Ends the person's other sessions in the transaction, one audit row each. */
  async #endOtherSessions(
    tx: Prisma.TransactionClient,
    staff: StaffPrincipal,
    context: AuthRequestContext,
    reason: Extract<RevokeReason, "password_changed" | "2fa_reset">,
    now: Date,
  ): Promise<number> {
    const ids = await this.repository.revokeOtherSessions(tx, staff.userId, staff.sessionId, now);
    for (const sessionId of ids) {
      await this.audit.append(
        tx,
        authEvent("auth.session.revoked", actorOf(staff), context, { sessionId, reason }),
      );
    }
    return ids.length;
  }

  /** Open sign-in step tokens and passkey challenges end with the change. */
  #cancelOpenSteps(userId: string): void {
    this.mfaTokens.removeForUser(userId);
    this.passkeyChallenges.removeForUser(userId);
  }
}

function actorOf(staff: StaffPrincipal) {
  return { type: "staff", userId: staff.userId } as const;
}
