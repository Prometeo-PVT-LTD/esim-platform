import { BadRequestException, HttpException, HttpStatus, Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { Encryption } from "../../core/crypto/encryption.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { errorBody } from "../../core/http/error-body.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent } from "./auth-audit.js";
import { AuthRepository } from "./auth.repository.js";
import { NOT_SIGNED_IN, type StaffPrincipal } from "./current-staff.js";
import { FailedAttempts } from "./failed-attempts.js";
import { totpSecretContext, verifyTotp } from "./totp.js";

export const STEP_UP_MESSAGES = {
  wrongCode: "The code is not correct",
  tooManyAttempts: "Too many failed attempts. Try again in 15 minutes.",
} as const;

/** The confirmation lost a race (the code's step was used meanwhile): same as a wrong code. */
class StepUpRaceLost extends Error {}

/**
 * The extra 2FA prompt before an action marked MFA (POST /auth/mfa). A correct code stamps
 * the session; the actions marked MFA are then allowed for 5 minutes. The rules are the
 * sign-in code step's: each code works once, and wrong codes count toward the client IP's
 * limit and the account lock (which ends the session). Only a full sign-in resets the count.
 */
@Injectable()
export class StepUpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AuthRepository,
    private readonly attempts: FailedAttempts,
    private readonly encryption: Encryption,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async confirm(staff: StaffPrincipal, code: string, context: AuthRequestContext): Promise<void> {
    if (await this.attempts.isLimited(context)) {
      throw new HttpException(
        errorBody("too_many_attempts", STEP_UP_MESSAGES.tooManyAttempts),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const now = this.clock.now();
    const user = await this.repository.findById(staff.userId);
    if (user?.status !== "active" || user.totpSecretEnc === null) {
      // Changed since the guard's check a moment ago.
      throw new HttpException({ message: NOT_SIGNED_IN }, HttpStatus.UNAUTHORIZED);
    }

    const secret = Buffer.from(
      this.encryption.decrypt(user.totpSecretEnc, totpSecretContext(user.id)),
      "base64",
    );
    const step = verifyTotp(secret, code, now, user.totpLastUsedStep);
    if (step !== null) {
      try {
        await this.prisma.$transaction(async (tx) => {
          if (!(await this.repository.confirmMfa(tx, user.id, staff.sessionId, step, now))) {
            throw new StepUpRaceLost();
          }
          await this.audit.append(
            tx,
            authEvent("auth.mfa.verified", { type: "staff", userId: user.id }, context, {
              sessionId: staff.sessionId,
            }),
          );
        });
        return;
      } catch (error) {
        if (!(error instanceof StepUpRaceLost)) throw error;
      }
    }

    await this.attempts.countForAccount(
      context,
      user.id,
      authEvent("auth.mfa.failed", { type: "staff", userId: user.id }, context, {
        reason: "wrong_code",
        purpose: "step_up",
      }),
    );
    throw new BadRequestException(errorBody("wrong_code", STEP_UP_MESSAGES.wrongCode));
  }
}
