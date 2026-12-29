import { type BlockList, isIP } from "node:net";
import type { PlatformConfig } from "../../core/config/config.js";
import { trustedProxyList } from "../../core/http/client-ip.js";

/** auth.ip_denied is written at most once per IP in this many minutes. */
export const IP_DENIED_AUDIT_MINUTES = 15;

/** How many IPs the denial memory holds; the oldest are forgotten first. */
export const IP_DENIED_MEMORY_MAX = 10_000;

/**
 * ADMIN_ALLOWED_IPS, read once at startup. The check is off only in development with an
 * empty list (the config refuses an empty list anywhere else).
 */
export class OfficeIpList {
  readonly #list: BlockList | null;

  constructor(config: Pick<PlatformConfig, "APP_ENV" | "ADMIN_ALLOWED_IPS">) {
    const off = config.APP_ENV === "development" && config.ADMIN_ALLOWED_IPS.length === 0;
    // Same entry format as TRUSTED_PROXIES: addresses and CIDR ranges, IPv4 or IPv6.
    this.#list = off ? null : trustedProxyList(config.ADMIN_ALLOWED_IPS);
  }

  get enabled(): boolean {
    return this.#list !== null;
  }

  /** True when the check is off, or the IP is in the list. "unknown" is never allowed. */
  allows(ip: string): boolean {
    if (!this.#list) return true;
    const family = isIP(ip);
    return family !== 0 && this.#list.check(ip, family === 4 ? "ipv4" : "ipv6");
  }
}

/**
 * Remembers when each refused IP was last audited, so one IP writes at most one
 * auth.ip_denied row per 15 minutes. Kept in memory (one API process in v1). Bounded:
 * expired entries are dropped, and past IP_DENIED_MEMORY_MAX the oldest are forgotten,
 * so a flood of addresses cannot fill the memory (a forgotten IP is audited again).
 */
export class IpDeniedMemory {
  readonly #lastAudited = new Map<string, number>();

  constructor(private readonly max = IP_DENIED_MEMORY_MAX) {}

  /** True when this refusal should be audited; it then counts as audited now. */
  shouldAudit(ip: string, now: Date): boolean {
    const time = now.getTime();
    const last = this.#lastAudited.get(ip);
    if (last !== undefined && time - last < IP_DENIED_AUDIT_MINUTES * 60_000) return false;
    // Re-inserted, so the Map's order stays oldest first.
    this.#lastAudited.delete(ip);
    this.#lastAudited.set(ip, time);
    // Oldest first, so expired entries always go before any that still count.
    for (const oldest of this.#lastAudited.keys()) {
      if (this.#lastAudited.size <= this.max) break;
      this.#lastAudited.delete(oldest);
    }
    return true;
  }

  get size(): number {
    return this.#lastAudited.size;
  }
}
