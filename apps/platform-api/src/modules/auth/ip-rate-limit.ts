import { Inject, Injectable } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";

/** Failed sign-in attempts allowed per client IP within the window, before 429. */
export const IP_LIMIT = { maxFailures: 20, windowMinutes: 15 } as const;

const WINDOW_MS = IP_LIMIT.windowMinutes * 60_000;

/**
 * Counts failed sign-in attempts (wrong password, wrong code, bad token) per client IP over
 * the last 15 minutes, in memory (one API process in v1). Successful attempts are not
 * counted. At 20 failures every attempt from that IP is refused until old failures drop out
 * of the window.
 */
@Injectable()
export class IpRateLimit {
  readonly #failures = new Map<string, number[]>();
  readonly #reported = new Map<string, number>();

  constructor(@Inject(CLOCK) private readonly clock: Clock) {}

  isLimited(ip: string): boolean {
    return this.#recent(ip).length >= IP_LIMIT.maxFailures;
  }

  recordFailure(ip: string): void {
    const recent = this.#recent(ip);
    recent.push(this.clock.now().getTime());
    this.#failures.set(ip, recent);
  }

  /**
   * True the first time an IP is refused in a window, so the refusal is reported (audited)
   * once per IP per 15 minutes, not on every attempt.
   */
  firstRefusalInWindow(ip: string): boolean {
    const now = this.clock.now().getTime();
    const last = this.#reported.get(ip);
    if (last !== undefined && now - last < WINDOW_MS) return false;
    this.#reported.set(ip, now);
    return true;
  }

  /** The failures of an IP still inside the window; older ones are dropped. */
  #recent(ip: string): number[] {
    const since = this.clock.now().getTime() - WINDOW_MS;
    const recent = (this.#failures.get(ip) ?? []).filter((time) => time > since);
    if (recent.length === 0) this.#failures.delete(ip);
    else this.#failures.set(ip, recent);
    return recent;
  }
}
