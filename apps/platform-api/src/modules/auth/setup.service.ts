import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { Encryption } from "../../core/crypto/encryption.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { type AuthRequestContext, authEvent } from "./auth-audit.js";
import { IpRateLimit } from "./ip-rate-limit.js";
import { hashPassword, passwordRuleProblem } from "./password.js";
import { hashToken } from "./random-token.js";
import { newTotpSecret, otpauthUri, totpSecretContext, verifyTotp } from "./totp.js";

export const SETUP_MESSAGES = {
  linkInvalid: "This setup link is not valid",
  passwordAlreadySet: "The password is already set",
  passwordFirst: "Set the password first",
  wrongCode: "The code is not correct",
  tooManyAttempts: "Too many failed attempts. Try again in 15 minutes.",
} as const;

export type SetupStep = "password" | "code";

export interface SetupInfo {
  readonly username: string;
  readonly name: string;
  readonly step: SetupStep;
}

interface OpenSetup {
  readonly inviteId: string;
  readonly user: {
    readonly id: string;
    readonly username: string;
    readonly name: string;
    readonly passwordHash: string | null;
    readonly totpSecretEnc: string | null;
  };
}

/**
 * The setup link of an invited staff member (the first owner, from create-owner):
 * 1. the password, once (only while none is set); the answer is the otpauth:// address of a
 *    new 2FA secret, shown this one time;
 * 2. a valid code from the authenticator app, which makes the account active and uses the
 *    link up (audited as auth.setup.completed). The person then signs in normally.
 * A link that is unknown, expired, revoked or used gets the same 404 answer.
 */
@Injectable()
export class SetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: Encryption,
    private readonly ipLimit: IpRateLimit,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async describe(token: string): Promise<SetupInfo> {
    const { user } = await this.#open(token);
    return {
      username: user.username,
      name: user.name,
      step: user.passwordHash === null ? "password" : "code",
    };
  }

  /** Sets the password and a new 2FA secret. Returns the otpauth:// address, once. */
  async setPassword(token: string, password: string): Promise<{ otpauthUri: string }> {
    const { user } = await this.#open(token);
    if (user.passwordHash !== null) {
      throw new ConflictException({ message: SETUP_MESSAGES.passwordAlreadySet });
    }
    const problem = passwordRuleProblem(password);
    if (problem) throw new BadRequestException({ message: problem });

    const secret = newTotpSecret();
    const { count } = await this.prisma.platformUser.updateMany({
      // Only while still invited and without a password: two requests at once set it once.
      where: { id: user.id, status: "invited", passwordHash: null },
      data: {
        passwordHash: await hashPassword(password),
        totpSecretEnc: this.encryption.encrypt(
          secret.toString("base64"),
          totpSecretContext(user.id),
        ),
        totpLastUsedStep: null,
        updatedAt: this.clock.now(),
      },
    });
    if (count === 0) throw new ConflictException({ message: SETUP_MESSAGES.passwordAlreadySet });
    return { otpauthUri: otpauthUri(secret, user.username) };
  }

  /**
   * Checks the first code from the authenticator app. Wrong codes count toward the client
   * IP's limit (as at sign-in); the link itself is never locked.
   */
  async confirmCode(token: string, code: string, context: AuthRequestContext): Promise<void> {
    if (this.ipLimit.isLimited(context.ip)) {
      // The same limit and the same once-per-15-minutes audit row as at sign-in.
      if (this.ipLimit.firstRefusalInWindow(context.ip)) {
        await this.audit.appendAlone(authEvent("auth.rate_limited", { type: "unknown" }, context));
      }
      throw new HttpException(
        { message: SETUP_MESSAGES.tooManyAttempts },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const { inviteId, user } = await this.#open(token);
    if (user.passwordHash === null || user.totpSecretEnc === null) {
      throw new ConflictException({ message: SETUP_MESSAGES.passwordFirst });
    }

    const now = this.clock.now();
    const secret = Buffer.from(
      this.encryption.decrypt(user.totpSecretEnc, totpSecretContext(user.id)),
      "base64",
    );
    const step = verifyTotp(secret, code, now, null);
    if (step === null) {
      this.ipLimit.recordFailure(context.ip);
      throw new BadRequestException({ message: SETUP_MESSAGES.wrongCode });
    }

    const done = await this.prisma
      .$transaction(async (tx) => {
        const accepted = await tx.platformInvite.updateMany({
          where: { id: inviteId, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
          data: { acceptedAt: now },
        });
        // The secret must be the one the code was checked against (not renewed meanwhile).
        const activated = await tx.platformUser.updateMany({
          where: { id: user.id, status: "invited", totpSecretEnc: user.totpSecretEnc },
          data: {
            status: "active",
            totpLastUsedStep: step,
            failedLoginCount: 0,
            lockedUntil: null,
            updatedAt: now,
          },
        });
        if (accepted.count !== 1 || activated.count !== 1) throw new SetupRaceLost();
        await this.audit.append(
          tx,
          authEvent("auth.setup.completed", { type: "staff", userId: user.id }, context, {
            inviteId,
          }),
        );
        return true;
      })
      .catch((error: unknown) => {
        if (error instanceof SetupRaceLost) return false;
        throw error;
      });
    if (!done) throw new NotFoundException({ message: SETUP_MESSAGES.linkInvalid });
  }

  /** The open invite of the link and its invited staff member, or 404. */
  async #open(token: string): Promise<OpenSetup> {
    const invite = await this.prisma.platformInvite.findUnique({
      where: { tokenHash: hashToken(token) },
      select: { id: true, email: true, acceptedAt: true, revokedAt: true, expiresAt: true },
    });
    const usable =
      invite &&
      invite.acceptedAt === null &&
      invite.revokedAt === null &&
      invite.expiresAt > this.clock.now();
    const user = usable
      ? await this.prisma.platformUser.findFirst({
          where: { email: invite.email, status: "invited" },
          select: { id: true, username: true, name: true, passwordHash: true, totpSecretEnc: true },
        })
      : null;
    if (!invite || !user) throw new NotFoundException({ message: SETUP_MESSAGES.linkInvalid });
    return { inviteId: invite.id, user };
  }
}

/** Rolls the transaction back when the link was used or renewed at the same moment. */
class SetupRaceLost extends Error {}
