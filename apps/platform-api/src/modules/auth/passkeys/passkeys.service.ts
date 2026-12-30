import { Inject, Injectable } from "@nestjs/common";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { decodeClientDataJSON, isoBase64URL, isoUint8Array } from "@simplewebauthn/server/helpers";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { CLOCK, type Clock } from "../../../core/clock.js";
import { PrismaService } from "../../../core/database/prisma.service.js";
import type { Prisma } from "../../../generated/prisma/client.js";
import { AuditWriter } from "../../audit/audit-writer.js";
import { type AuthRequestContext, authEvent } from "../auth-audit.js";
import type { StaffPrincipal } from "../current-staff.js";
import { FailedAttempts } from "../failed-attempts.js";
import { PasskeyChallengeStore, type PasskeyPurpose } from "./passkey-challenge-store.js";
import { MAX_PASSKEYS, PasskeyRepository, type PasskeyView } from "./passkey.repository.js";
import type { AddPasskeyBody, authenticationResponseSchema } from "./passkey.schemas.js";
import type { z } from "zod";
import { PASSKEY_CHALLENGE_MINUTES, RP_NAME, WebAuthnConfig } from "./webauthn-config.js";

/** Why adding a passkey was refused. */
export type PasskeyRefusal =
  /** The person already has the most passkeys allowed. 409. */
  | "passkey_limit"
  /** The browser's answer didn't check out (challenge, origin, user verification…). 400. */
  | "passkey_failed"
  /** This passkey is already registered. 409. */
  | "passkey_exists"
  /** A passkey was asked for, but the person has none. 409. */
  | "no_passkey";

export const PASSKEY_MESSAGES: Record<PasskeyRefusal | "notFound", string> = {
  passkey_limit: `You already have ${MAX_PASSKEYS} passkeys. Remove one first.`,
  passkey_failed: "The passkey could not be verified. Ask for new options and try again.",
  passkey_exists: "This passkey is already registered",
  no_passkey: "You have no passkey. Use the code from your authenticator app.",
  notFound: "Passkey not found",
};

export type PasskeyResult<T> = { ok: true; value: T } | { ok: false; refusal: PasskeyRefusal };

/** The ceremonies where a passkey proves who the person is. */
export type AssertionPurpose = Exclude<PasskeyPurpose, "register">;

/** The result of checking a passkey answer at sign-in or at the extra 2FA prompt. */
export type AssertionOutcome =
  | {
      readonly ok: true;
      readonly passkey: { id: string; storedCount: bigint; newCount: number };
    }
  /** challenge: unknown, expired, used or someone else's; verification: the answer failed. */
  | { readonly ok: false; readonly reason: "challenge" | "verification" }
  /** Both counters are above 0 and the new one is not greater: the passkey may be a copy. */
  | {
      readonly ok: false;
      readonly reason: "counter_mismatch";
      readonly passkey: { id: string; credentialId: string; name: string };
    };

export type AuthenticationResponse = z.infer<typeof authenticationResponseSchema>;

/**
 * The challenge inside the browser's answer, or null if it can't be read. Only used to find
 * the stored challenge; the library then checks the whole answer against it.
 */
export function challengeOf(clientDataJSON: string): string | null {
  try {
    const { challenge } = decodeClientDataJSON(clientDataJSON);
    return typeof challenge === "string" && challenge.length > 0 ? challenge : null;
  } catch {
    return null;
  }
}

/**
 * A signed-in staff member's own passkeys (see README.md): list, add and remove. A passkey
 * is a second factor next to the 2FA code, never a way to sign in without the password.
 * Adding one always needs user verification (PIN or biometrics) on the device.
 */
@Injectable()
export class PasskeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passkeys: PasskeyRepository,
    private readonly challenges: PasskeyChallengeStore,
    private readonly webauthn: WebAuthnConfig,
    private readonly audit: AuditWriter,
    private readonly attempts: FailedAttempts,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  list(userId: string): Promise<PasskeyView[]> {
    return this.passkeys.listOwn(userId);
  }

  /** The options for navigator.credentials.create(). Their challenge works once, for 5 minutes. */
  async registrationOptions(
    staff: StaffPrincipal,
  ): Promise<PasskeyResult<PublicKeyCredentialCreationOptionsJSON>> {
    const user = await this.prisma.platformUser.findUniqueOrThrow({
      where: { id: staff.userId },
      select: { username: true, name: true },
    });
    const existing = await this.passkeys.credentialIdsOf(staff.userId);
    if (existing.length >= MAX_PASSKEYS) return { ok: false, refusal: "passkey_limit" };
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: this.webauthn.rpId,
      userName: user.username,
      userDisplayName: user.name,
      userID: isoUint8Array.fromUTF8String(staff.userId),
      // As bytes: the browser then sends back exactly the base64url text the store issued.
      challenge: isoBase64URL.toBuffer(this.challenges.issue(staff.userId, "register")),
      timeout: PASSKEY_CHALLENGE_MINUTES * 60_000,
      attestationType: "none",
      excludeCredentials: existing.map((id) => ({ id })),
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    });
    return { ok: true, value: options };
  }

  /**
   * Checks the browser's answer and saves the passkey. A refused answer is audited as
   * auth.passkey.failed (with a short reason only); a saved one as auth.passkey.added.
   */
  async add(
    staff: StaffPrincipal,
    body: AddPasskeyBody,
    context: AuthRequestContext,
  ): Promise<PasskeyResult<PasskeyView>> {
    const actor = { type: "staff", userId: staff.userId } as const;
    const fail = async (reason: string): Promise<PasskeyResult<PasskeyView>> => {
      await this.audit.appendAlone(
        authEvent("auth.passkey.failed", actor, context, { step: "register", reason }),
      );
      return { ok: false, refusal: "passkey_failed" };
    };

    const challenge = challengeOf(body.response.response.clientDataJSON);
    if (!challenge || !this.challenges.consume(challenge, staff.userId, "register")) {
      return fail("challenge");
    }
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.webauthn.origin,
        expectedRPID: this.webauthn.rpId,
        requireUserVerification: true,
      });
    } catch {
      // The library's message can describe the answer; only a reason code is kept.
      return fail("verification");
    }
    if (!verified.verified) return fail("verification");
    const { credential } = verified.registrationInfo;

    const now = this.clock.now();
    try {
      return await this.prisma.$transaction(async (tx) => {
        if ((await this.passkeys.countOwn(tx, staff.userId)) >= MAX_PASSKEYS) {
          return { ok: false, refusal: "passkey_limit" } as const;
        }
        const saved = await this.passkeys.create(
          tx,
          {
            userId: staff.userId,
            credentialId: credential.id,
            publicKey: credential.publicKey,
            signCount: credential.counter,
            name: body.name,
          },
          now,
        );
        await this.audit.append(
          tx,
          authEvent("auth.passkey.added", actor, context, {
            credentialId: saved.credentialId,
            name: saved.name,
          }),
        );
        const view: PasskeyView = {
          id: saved.id,
          name: saved.name,
          createdAt: now.toISOString(),
          lastUsedAt: null,
          flaggedAt: null,
        };
        return { ok: true, value: view } as const;
      });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "P2002") {
        return { ok: false, refusal: "passkey_exists" };
      }
      throw error;
    }
  }

  /**
   * The options for navigator.credentials.get(), limited to the person's own passkeys. The
   * challenge works once, for 5 minutes, for this purpose and tied to `boundTo` (the sign-in
   * step token, or the session of the extra 2FA prompt). no_passkey when they have none.
   */
  async authenticationOptions(
    userId: string,
    purpose: AssertionPurpose,
    boundTo: string,
  ): Promise<PasskeyResult<PublicKeyCredentialRequestOptionsJSON>> {
    const ids = await this.passkeys.credentialIdsOf(userId);
    if (ids.length === 0) return { ok: false, refusal: "no_passkey" };
    const options = await generateAuthenticationOptions({
      rpID: this.webauthn.rpId,
      allowCredentials: ids.map((id) => ({ id })),
      challenge: isoBase64URL.toBuffer(this.challenges.issue(userId, purpose, boundTo)),
      timeout: PASSKEY_CHALLENGE_MINUTES * 60_000,
      userVerification: "required",
    });
    return { ok: true, value: options };
  }

  /**
   * Checks a passkey answer: the challenge (used up either way), that the passkey is one of
   * the person's own, the origin and RP ID, user verification, the signature and the
   * counter. Saves nothing; the caller records a success with markUsed in its transaction,
   * or a failure with recordFailure.
   */
  async verifyAssertion(
    userId: string,
    purpose: AssertionPurpose,
    response: AuthenticationResponse,
    boundTo: string,
  ): Promise<AssertionOutcome> {
    const challenge = challengeOf(response.response.clientDataJSON);
    if (!challenge || !this.challenges.consume(challenge, userId, purpose, boundTo)) {
      return { ok: false, reason: "challenge" };
    }
    const passkey = await this.passkeys.findOwnByCredentialId(userId, response.id);
    if (!passkey) return { ok: false, reason: "verification" };

    let newCount: number;
    try {
      const verified = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: this.webauthn.origin,
        expectedRPID: this.webauthn.rpId,
        // The counter rule is checked below (zeros allowed), so the library is given 0.
        credential: { id: passkey.credentialId, publicKey: passkey.publicKey, counter: 0 },
        requireUserVerification: true,
      });
      if (!verified.verified) return { ok: false, reason: "verification" };
      newCount = verified.authenticationInfo.newCounter;
    } catch {
      // The library's message can describe the answer; only a reason code is kept.
      return { ok: false, reason: "verification" };
    }

    if (passkey.signCount > 0n && newCount > 0 && BigInt(newCount) <= passkey.signCount) {
      return {
        ok: false,
        reason: "counter_mismatch",
        passkey: { id: passkey.id, credentialId: passkey.credentialId, name: passkey.name },
      };
    }
    return { ok: true, passkey: { id: passkey.id, storedCount: passkey.signCount, newCount } };
  }

  /** Records a successful use in the caller's transaction. False if a use at the same moment won. */
  markUsed(
    tx: Prisma.TransactionClient,
    outcome: Extract<AssertionOutcome, { ok: true }>,
    now: Date,
  ): Promise<boolean> {
    return this.passkeys.markUsed(tx, outcome.passkey, now);
  }

  /**
   * A failed passkey at sign-in or the extra 2FA prompt counts like a wrong 2FA code:
   * toward the client IP's limit and the account lock. Audited as auth.passkey.failed, or
   * auth.passkey.counter_mismatch (the passkey is then flagged but stays registered).
   * Returns true when this failure locked the account.
   */
  async recordFailure(
    context: AuthRequestContext,
    userId: string,
    outcome: Extract<AssertionOutcome, { ok: false }>,
    step: AssertionPurpose,
  ): Promise<boolean> {
    const actor = { type: "staff", userId } as const;
    if (outcome.reason === "counter_mismatch") {
      await this.passkeys.flagCounterMismatch(outcome.passkey.id, this.clock.now());
      return this.attempts.countForAccount(
        context,
        userId,
        authEvent("auth.passkey.counter_mismatch", actor, context, {
          step,
          credentialId: outcome.passkey.credentialId,
          name: outcome.passkey.name,
        }),
      );
    }
    return this.attempts.countForAccount(
      context,
      userId,
      authEvent("auth.passkey.failed", actor, context, { step, reason: outcome.reason }),
    );
  }

  /** Removes one of the person's own passkeys. False when it isn't theirs or doesn't exist. */
  async remove(staff: StaffPrincipal, id: string, context: AuthRequestContext): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return this.prisma.$transaction(async (tx) => {
      const removed = await this.passkeys.deleteOwn(tx, staff.userId, id);
      if (!removed) return false;
      await this.audit.append(
        tx,
        authEvent("auth.passkey.removed", { type: "staff", userId: staff.userId }, context, {
          credentialId: removed.credentialId,
          name: removed.name,
        }),
      );
      return true;
    });
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
