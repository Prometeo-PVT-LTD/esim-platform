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
}

/** Nest injection token for the PlatformConfig object. */
export const PLATFORM_CONFIG = Symbol("PLATFORM_CONFIG");

export const DEFAULT_PORT = 5000;

const appEnvSchema = z.enum(["production", "development"]);
const portSchema = z.coerce.number().int().min(1).max(65535);
const ipOrRangeSchema = z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()]);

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

  const allowedIps: string[] = [];
  const rawIps = env.ADMIN_ALLOWED_IPS?.trim() ?? "";
  if (rawIps === "") {
    // Checked against the final APP_ENV, so a wrong APP_ENV never turns the check off.
    if (appEnv === "production") {
      problems.push(
        "ADMIN_ALLOWED_IPS: list at least one IP address or CIDR range (it may be empty only when APP_ENV is development)",
      );
    }
  } else {
    rawIps.split(",").forEach((entry, index) => {
      const value = entry.trim();
      if (ipOrRangeSchema.safeParse(value).success) allowedIps.push(value);
      else {
        problems.push(`ADMIN_ALLOWED_IPS: entry ${index + 1} is not an IP address or CIDR range`);
      }
    });
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({
    APP_ENV: appEnv,
    PORT: port,
    ADMIN_ALLOWED_IPS: Object.freeze(allowedIps),
  });
}
