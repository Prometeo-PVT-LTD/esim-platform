import { isAbsolute } from "node:path";
import { z } from "zod";
import { readSecretFile } from "../secrets/file-secret-store.js";

/** The settings for deploying tenants. Only the worker reads them. All of them, or none. */
export const DEPLOY_VARIABLES = [
  "PODMAN_SOCKET",
  "TENANT_API_IMAGE",
  "TENANT_NETWORK",
  "TENANT_DB_HOST",
  "TENANT_DB_PORT",
  "TENANT_DB_ADMIN_URL_FILE",
] as const;

type DeployVariable = (typeof DEPLOY_VARIABLES)[number];

/** Where and how the worker deploys tenants. Read-only: frozen after it is checked. */
export interface DeployConfig {
  /** Path of Podman's Unix socket. */
  readonly podmanSocket: string;
  /** The tenant API image, without a version, e.g. "ghcr.io/example/esim-tenant-api". */
  readonly tenantApiImage: string;
  /** The Podman network that tenant containers and the tenant database share. */
  readonly tenantNetwork: string;
  /** Address of the tenant database server as the tenant containers see it. */
  readonly tenantDbHost: string;
  readonly tenantDbPort: number;
  /**
   * The URL the worker uses to create tenant databases. A function, so the password never
   * appears when the config is printed or serialised.
   */
  readonly tenantDbAdminUrl: () => string;
}

/** Nest injection token. The value is a DeployConfig, or null when deploys are not set up. */
export const DEPLOY_CONFIG = Symbol("DEPLOY_CONFIG");

/** Thrown when the deploy settings are incomplete or invalid. Never includes their values. */
export class DeployConfigError extends Error {
  override readonly name = "DeployConfigError";

  constructor(readonly problems: readonly string[]) {
    super(`Invalid deploy settings. Fix these:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

/** Thrown by every deploy action when none of the deploy settings are set. */
export class DeployNotConfiguredError extends Error {
  override readonly name = "DeployNotConfiguredError";

  constructor() {
    super(`Tenant deploys are not set up. Set ${DEPLOY_VARIABLES.join(", ")} on the worker.`);
  }
}

/** Lowercase registry path. No tag or digest: the version is chosen for each deploy. */
const IMAGE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d{1,5}(?=\/))?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+$/;
const NETWORK = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const hostSchema = z.union([z.hostname(), z.ipv4()]);

function isPort(value: string): boolean {
  return /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}

/** A postgresql:// URL that names a user, a password, a host and a database. */
function isAdminUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      ["postgresql:", "postgres:"].includes(url.protocol) &&
      url.username !== "" &&
      url.password !== "" &&
      url.hostname !== "" &&
      url.pathname.length > 1
    );
  } catch {
    return false;
  }
}

/**
 * Reads the deploy settings. Returns null when none are set: the worker then starts, but
 * every deploy action fails. When only some are set, or one is wrong, it throws and names
 * them all, never their values.
 */
export function loadDeployConfig(env: NodeJS.ProcessEnv): DeployConfig | null {
  const values = new Map<DeployVariable, string>();
  for (const variable of DEPLOY_VARIABLES) {
    const value = env[variable]?.trim();
    if (value) values.set(variable, value);
  }
  if (values.size === 0) return null;

  const problems: string[] = [];
  const read = (variable: DeployVariable, isValid: (v: string) => boolean, rule: string) => {
    const value = values.get(variable);
    if (value === undefined) problems.push(`${variable}: missing`);
    else if (!isValid(value)) problems.push(`${variable}: ${rule}`);
    return value ?? "";
  };

  const podmanSocket = read("PODMAN_SOCKET", isAbsolute, "must be an absolute path");
  const tenantApiImage = read(
    "TENANT_API_IMAGE",
    (v) => IMAGE.test(v),
    "must be a full image name with its registry and without a version",
  );
  const tenantNetwork = read(
    "TENANT_NETWORK",
    (v) => NETWORK.test(v),
    "must be a Podman network name",
  );
  const tenantDbHost = read(
    "TENANT_DB_HOST",
    (v) => hostSchema.safeParse(v).success,
    "must be a host name or an IPv4 address",
  );
  const tenantDbPort = read("TENANT_DB_PORT", isPort, "must be a whole number from 1 to 65535");
  const adminUrlFile = read("TENANT_DB_ADMIN_URL_FILE", () => true, "");

  let adminUrl = "";
  if (adminUrlFile) {
    const secret = readSecretFile("TENANT_DB_ADMIN_URL_FILE", adminUrlFile);
    if ("problem" in secret) problems.push(secret.problem);
    else if (isAdminUrl(secret.value)) adminUrl = secret.value;
    else {
      problems.push(
        "TENANT_DB_ADMIN_URL_FILE: must hold a postgresql:// URL with a user, password, host and database",
      );
    }
  }

  if (problems.length > 0) throw new DeployConfigError(problems);
  return Object.freeze({
    podmanSocket,
    tenantApiImage,
    tenantNetwork,
    tenantDbHost,
    tenantDbPort: Number(tenantDbPort),
    tenantDbAdminUrl: () => adminUrl,
  });
}
