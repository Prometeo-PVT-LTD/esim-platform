import { z } from "zod";

/** Which safety checks apply. Unset means production, so a forgotten value fails safe. */
export type AppEnv = "production" | "development";

/** The platform's plain settings (no secrets). Read-only: frozen after it is checked. */
export interface PlatformConfig {
  readonly APP_ENV: AppEnv;
  readonly PORT: number;
  /**
   * IP addresses and CIDR ranges allowed to use the admin app. Never empty in production;
   * empty in development means the check is off.
   */
  readonly ADMIN_ALLOWED_IPS: readonly string[];
  /**
   * The admin app's address (scheme, host and port, e.g. https://admin.example.com).
   * State-changing requests must come from it (Origin check), and setup links point to it.
   */
  readonly ADMIN_APP_ORIGIN: string;
  /**
   * IP addresses and CIDR ranges of proxies whose X-Forwarded-For header is trusted (the
   * admin app). Empty: the header is never trusted.
   */
  readonly TRUSTED_PROXIES: readonly string[];
  /**
   * The domain under which tenants get their address, <slug>.<domain>. Null: not set, so new
   * tenants cannot be created.
   */
  readonly TENANT_BASE_DOMAIN: string | null;
}

/** Nest injection token for the PlatformConfig object. */
export const PLATFORM_CONFIG = Symbol("PLATFORM_CONFIG");

export const DEFAULT_PORT = 5000;

const appEnvSchema = z.enum(["production", "development"]);
const portSchema = z.coerce.number().int().min(1).max(65535);
/** Lowercase, and short enough for the longest slug and a dot in front of it. */
const baseDomainSchema = z
  .hostname()
  .max(253 - 33)
  .regex(/^[a-z0-9.-]+$/);
const ipOrRangeSchema = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

/** Reads a comma-separated list of IP addresses and CIDR ranges. Empty gives []. */
function ipList(name: string, raw: string, problems: string[]): string[] {
  const list: string[] = [];
  if (raw === "") return list;
  raw.split(",").forEach((entry, index) => {
    const value = entry.trim();
    if (ipOrRangeSchema.safeParse(value).success) list.push(value);
    else problems.push(`${name}: entry ${index + 1} is not an IP address or CIDR range`);
  });
  return list;
}

/**
 * An origin as browsers send it: http(s), a host, maybe a port, and nothing else (no path,
 * query or trailing slash). Returns null if the value is not one.
 */
function parseOrigin(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin === raw ? url : null;
  } catch {
    return null;
  }
}

/** Thrown when settings are missing or invalid. Names the variables, never their values. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";

  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid configuration. Fix these environment variables:\n${problems
        .map((p) => `  - ${p}`)
        .join("\n")}`,
    );
  }
}

/**
 * Reads and checks every plain setting. Reports all problems at once. Messages name the
 * variable (and the position in a list), never the value.
 */
export function loadConfig(env: NodeJS.ProcessEnv): PlatformConfig {
  const problems: string[] = [];

  let appEnv: AppEnv = "production";
  const rawAppEnv = env.APP_ENV?.trim();
  if (rawAppEnv) {
    const parsed = appEnvSchema.safeParse(rawAppEnv);
    if (parsed.success) appEnv = parsed.data;
    else problems.push("APP_ENV: must be production or development");
  }

  let port = DEFAULT_PORT;
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    const parsed = portSchema.safeParse(rawPort);
    if (parsed.success && /^\d+$/.test(rawPort)) port = parsed.data;
    else problems.push("PORT: must be a whole number from 1 to 65535");
  }

  const rawIps = env.ADMIN_ALLOWED_IPS?.trim() ?? "";
  // Checked against the final APP_ENV, so a wrong APP_ENV never turns the check off.
  if (rawIps === "" && appEnv === "production") {
    problems.push(
      "ADMIN_ALLOWED_IPS: list at least one IP address or CIDR range (it may be empty only when APP_ENV is development)",
    );
  }
  const allowedIps = ipList("ADMIN_ALLOWED_IPS", rawIps, problems);

  const adminAppOrigin = env.ADMIN_APP_ORIGIN?.trim() ?? "";
  if (adminAppOrigin === "") {
    problems.push("ADMIN_APP_ORIGIN: set the admin app's address, e.g. https://admin.example.com");
  } else {
    const origin = parseOrigin(adminAppOrigin);
    if (!origin) {
      problems.push(
        "ADMIN_APP_ORIGIN: must be an address like https://admin.example.com (no path or trailing slash)",
      );
    } else if (appEnv === "production" && origin.protocol !== "https:") {
      problems.push("ADMIN_APP_ORIGIN: must start with https:// in production");
    }
  }

  const trustedProxies = ipList("TRUSTED_PROXIES", env.TRUSTED_PROXIES?.trim() ?? "", problems);

  const tenantBaseDomain = env.TENANT_BASE_DOMAIN?.trim() || null;
  if (tenantBaseDomain !== null && !baseDomainSchema.safeParse(tenantBaseDomain).success) {
    problems.push(
      "TENANT_BASE_DOMAIN: must be a domain in lowercase, e.g. ourplatform.com (no https:// or port)",
    );
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({
    APP_ENV: appEnv,
    PORT: port,
    ADMIN_ALLOWED_IPS: Object.freeze(allowedIps),
    ADMIN_APP_ORIGIN: adminAppOrigin,
    TRUSTED_PROXIES: Object.freeze(trustedProxies),
    TENANT_BASE_DOMAIN: tenantBaseDomain,
  });
}
