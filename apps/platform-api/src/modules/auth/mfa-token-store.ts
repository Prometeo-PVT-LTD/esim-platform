import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { hashToken, newRandomToken } from "./random-token.js";

/** How long the token from the password step stays valid. */
export const MFA_TOKEN_MINUTES = 5;

interface Entry {
  readonly userId: string;
  /** Hash of the user's password hash when the token was given: a password change ends it. */
  readonly passwordFingerprint: string;
  readonly expiresAt: number;
}

export interface MfaTokenEntry {
  readonly userId: string;
  readonly passwordFingerprint: string;
}

/** A short fingerprint of a stored password hash, so a password change can be noticed. */
export function passwordFingerprint(passwordHash: string): string {
  return hashToken(passwordHash);
}

/**
 * The tokens given out by the password step, kept in memory (one API process in v1; a
 * restart simply means signing in again). Only each token's hash is kept. A token is valid
 * for 5 minutes, for one user, and is removed when it is used up.
 */
@Injectable()
export class MfaTokenStore {
  readonly #entries = new Map<string, Entry>();

  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  issue(userId: string, passwordHash: string): string {
    this.#sweep();
    const token = newRandomToken();
    this.#entries.set(hashToken(token), {
      userId,
      passwordFingerprint: passwordFingerprint(passwordHash),
      expiresAt: this.clock.now().getTime() + MFA_TOKEN_MINUTES * 60_000,
    });
    return token;
  }

  /** The token's entry, or null if it is unknown, used up or expired. */
  find(token: string): MfaTokenEntry | null {
    const key = hashToken(token);
    const entry = this.#entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.clock.now().getTime()) {
      this.#entries.delete(key);
      return null;
    }
    return { userId: entry.userId, passwordFingerprint: entry.passwordFingerprint };
  }

  /** Uses the token up. */
  remove(token: string): void {
    this.#entries.delete(hashToken(token));
  }

  /** Ends every token of a user (for example when the account is locked). */
  removeForUser(userId: string): void {
    for (const [key, entry] of this.#entries) {
      if (entry.userId === userId) this.#entries.delete(key);
    }
  }

  /** Drops expired tokens, so memory does not grow. */
  #sweep(): void {
    const now = this.clock.now().getTime();
    for (const [key, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(key);
    }
  }
}
