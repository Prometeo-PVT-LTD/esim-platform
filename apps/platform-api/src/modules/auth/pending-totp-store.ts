import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";

/** How long a new 2FA secret waits for its first code (the same as the MFA window). */
export const PENDING_TOTP_MINUTES = 5;

/** Most pending secrets kept at once; the oldest are dropped first. */
const MAX_ENTRIES = 10_000;

interface Entry {
  /** The new secret, encrypted exactly as platform_user.totp_secret_enc stores it. */
  readonly secretEnc: string;
  /** The session that started the reset; only it can confirm. */
  readonly sessionId: string;
  readonly expiresAt: number;
}

/**
 * New 2FA secrets waiting for their first code (POST /auth/2fa/reset), kept in memory
 * like the sign-in step tokens (one API process in v1; a restart only means starting the
 * reset again). One per person: starting again replaces it. The secret is only ever held
 * encrypted, and is removed once confirmed or after 5 minutes.
 */
@Injectable()
export class PendingTotpStore {
  readonly #entries = new Map<string, Entry>();

  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  put(userId: string, sessionId: string, secretEnc: string): void {
    this.#sweep();
    this.#entries.delete(userId);
    while (this.#entries.size >= MAX_ENTRIES) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    this.#entries.set(userId, {
      secretEnc,
      sessionId,
      expiresAt: this.clock.now().getTime() + PENDING_TOTP_MINUTES * 60_000,
    });
  }

  /** The pending secret of this person, if started by this session and not expired. */
  find(userId: string, sessionId: string): string | null {
    const entry = this.#entries.get(userId);
    if (!entry || entry.sessionId !== sessionId) return null;
    if (entry.expiresAt <= this.clock.now().getTime()) {
      this.#entries.delete(userId);
      return null;
    }
    return entry.secretEnc;
  }

  /** Removes it only if it is still this one (not replaced by a newer start). */
  remove(userId: string, secretEnc: string): void {
    if (this.#entries.get(userId)?.secretEnc === secretEnc) this.#entries.delete(userId);
  }

  /** Ends a person's pending reset (disabled, password changed). */
  removeForUser(userId: string): void {
    this.#entries.delete(userId);
  }

  /** How many are kept, for tests. */
  get size(): number {
    return this.#entries.size;
  }

  #sweep(): void {
    const now = this.clock.now().getTime();
    for (const [userId, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(userId);
    }
  }
}
