import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../../core/clock.js";
import { hashToken, newRandomToken } from "../random-token.js";
import { PASSKEY_CHALLENGE_MINUTES } from "./webauthn-config.js";

/** What a challenge was given for. A challenge works only for its own purpose. */
export type PasskeyPurpose = "register" | "sign_in" | "step_up";

/** Most challenges kept at once; the oldest are dropped first. */
const MAX_ENTRIES = 10_000;

interface Entry {
  readonly userId: string;
  readonly purpose: PasskeyPurpose;
  /** Hash of what the challenge is also tied to (the sign-in step token), or null. */
  readonly boundTo: string | null;
  readonly expiresAt: number;
}

/**
 * Passkey challenges, kept in memory like the sign-in step tokens (one API process in v1;
 * a restart only means asking for new options). Only each challenge's hash is kept. A
 * challenge is random, lasts 5 minutes, belongs to one user and purpose, and is removed
 * the first time it is presented, whether or not the passkey then checks out. Asking for
 * new options replaces the user's open challenge for that purpose.
 */
@Injectable()
export class PasskeyChallengeStore {
  readonly #entries = new Map<string, Entry>();

  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  /** A new challenge (base64url). `boundTo` is a value it must be presented with again. */
  issue(userId: string, purpose: PasskeyPurpose, boundTo: string | null = null): string {
    this.#sweep();
    for (const [hash, entry] of this.#entries) {
      if (entry.userId === userId && entry.purpose === purpose) this.#entries.delete(hash);
    }
    while (this.#entries.size >= MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    const challenge = newRandomToken();
    this.#entries.set(hashToken(challenge), {
      userId,
      purpose,
      boundTo: boundTo === null ? null : hashToken(boundTo),
      expiresAt: this.clock.now().getTime() + PASSKEY_CHALLENGE_MINUTES * 60_000,
    });
    return challenge;
  }

  /**
   * True when the challenge is open, unexpired, and was given to this user for this purpose
   * (and tied to `boundTo`, if it was). The challenge is used up either way.
   */
  consume(
    challenge: string,
    userId: string,
    purpose: PasskeyPurpose,
    boundTo: string | null = null,
  ): boolean {
    const hash = hashToken(challenge);
    const entry = this.#entries.get(hash);
    if (!entry) return false;
    this.#entries.delete(hash);
    return (
      entry.userId === userId &&
      entry.purpose === purpose &&
      entry.boundTo === (boundTo === null ? null : hashToken(boundTo)) &&
      entry.expiresAt > this.clock.now().getTime()
    );
  }

  /** Ends every open challenge of a user (disabled, password changed, 2FA reset). */
  removeForUser(userId: string): void {
    for (const [hash, entry] of this.#entries) {
      if (entry.userId === userId) this.#entries.delete(hash);
    }
  }

  /** How many challenges are kept, for tests. */
  get size(): number {
    return this.#entries.size;
  }

  #sweep(): void {
    const now = this.clock.now().getTime();
    for (const [hash, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(hash);
    }
  }
}
