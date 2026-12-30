import { createHash } from "node:crypto";
import type { DeployConfig } from "../../core/config/deploy-config.js";
import { secretName, type SecretPurpose } from "../secrets/secret-names.js";
import { tenantLabels, type TenantRef } from "../secrets/tenant-ref.js";
import type { TenantSettings } from "./deploy-adapter.js";
import type { ContainerSpec, HealthCheck, SecretMount } from "./podman/podman-client.js";

/** The "node" user of the tenant image. */
const UID = 1000;

/** The port the tenant's API listens on, inside the tenant network only. */
export const TENANT_API_PORT = 5100;

/**
 * Which secret each *_FILE variable of the tenant points to. The service key is left out on
 * purpose: a tenant only ever gets its hash. A test checks that these are the names in
 * packages/contracts/src/tenant-env.ts.
 */
export const SECRET_FILES: Readonly<Record<string, SecretPurpose>> = {
  DATABASE_URL_FILE: "db-url",
  YESIM_TOKEN_FILE: "yesim-token",
  SFTP_KEY_FILE: "sftp-key",
  SFTP_PASSWORD_FILE: "sftp-password",
  JWT_SIGNING_KEY_FILE: "jwt-signing-key",
  PLATFORM_PUBLIC_KEY_FILE: "platform-public-key",
  SERVICE_KEY_HASH_FILE: "service-key-hash",
};

const SFTP_CHOICE: readonly SecretPurpose[] = ["sftp-key", "sftp-password"];

/** The secrets every tenant needs. It also needs one of SFTP_CHOICE. */
export const REQUIRED_SECRETS = Object.values(SECRET_FILES).filter(
  (purpose) => !SFTP_CHOICE.includes(purpose),
);
export type SftpSecret = "sftp-key" | "sftp-password";

export interface TenantService {
  /** The last part of the container's name. */
  readonly key: string;
  /** The image, without its version. */
  readonly image: (config: DeployConfig) => string;
  readonly command: readonly string[];
  /** Without one, the service only has to keep running. */
  readonly healthCheck?: HealthCheck;
}

/** Asks a service in the same container for /health. The image has Node, but no curl. */
function healthOnPort(port: number): HealthCheck {
  const script = `fetch("http://127.0.0.1:${port}/health").then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))`;
  return {
    command: ["node", "-e", script],
    intervalSeconds: 30,
    timeoutSeconds: 5,
    startPeriodSeconds: 60,
    retries: 3,
  };
}

/**
 * The containers of one tenant, in the order they start. To add the web app, add an entry
 * here with its own image (a new setting) and health check.
 */
export const TENANT_SERVICES: readonly TenantService[] = [
  {
    key: "api",
    image: (config) => config.tenantApiImage,
    command: ["node", "dist/main.api.js"],
    healthCheck: healthOnPort(TENANT_API_PORT),
  },
  {
    key: "worker",
    image: (config) => config.tenantApiImage,
    command: ["node", "dist/main.worker.js"],
  },
];

export const SETTINGS_LABEL = "strata.settings";

/** For example "strata-demo-api". Also its address on the tenant network. */
export function containerName(tenant: TenantRef, service: string): string {
  return `strata-${tenant.slug}-${service}`;
}

/** Mounts these secrets as files that only the app's user can read. */
function secretFiles(tenant: TenantRef, purposes: readonly SecretPurpose[]) {
  const env: Record<string, string> = {};
  const secrets: SecretMount[] = [];
  for (const [variable, purpose] of Object.entries(SECRET_FILES)) {
    if (!purposes.includes(purpose)) continue;
    const target = purpose.replaceAll("-", "_");
    env[variable] = `/run/secrets/${target}`;
    secrets.push({
      source: secretName(tenant, purpose),
      target,
      uid: UID,
      gid: UID,
      mode: 0o400,
    });
  }
  return { env, secrets };
}

/** The container of one service. */
export function serviceContainer(
  tenant: TenantRef,
  service: TenantService,
  config: DeployConfig,
  version: string,
  settings: TenantSettings,
  sftpSecret: SftpSecret,
): ContainerSpec {
  const files = secretFiles(tenant, [...REQUIRED_SECRETS, sftpSecret]);
  const values = {
    TENANT_ID: tenant.id,
    APP_URL: settings.appUrl,
    SFTP_HOST: settings.sftpHost,
    SFTP_USER: settings.sftpUser,
  };
  return withLabels(tenant, {
    name: containerName(tenant, service.key),
    image: `${service.image(config)}:${version}`,
    command: service.command,
    env: { ...values, ...files.env },
    user: `${UID}:${UID}`,
    network: config.tenantNetwork,
    restartPolicy: "always",
    secrets: files.secrets,
    healthCheck: service.healthCheck,
  });
}

/** The one-off container for the migrate command. It gets the database URL and nothing else. */
export function migrateContainer(
  tenant: TenantRef,
  config: DeployConfig,
  version: string,
): ContainerSpec {
  const files = secretFiles(tenant, ["db-url"]);
  return withLabels(tenant, {
    name: containerName(tenant, "migrate"),
    image: `${config.tenantApiImage}:${version}`,
    command: ["node", "dist/migrate.js"],
    env: files.env,
    user: `${UID}:${UID}`,
    network: config.tenantNetwork,
    restartPolicy: "no",
    secrets: files.secrets,
  });
}

/** Adds the owner labels, and a hash of everything else to notice a different container. */
function withLabels(tenant: TenantRef, spec: Omit<ContainerSpec, "labels">): ContainerSpec {
  const hash = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  return { ...spec, labels: { ...tenantLabels(tenant), [SETTINGS_LABEL]: hash } };
}
