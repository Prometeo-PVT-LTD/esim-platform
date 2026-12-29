import { setTimeout as sleep } from "node:timers/promises";
import type { AppEnv } from "../../core/config/config.js";
import { type DeployConfig, DeployNotConfiguredError } from "../../core/config/deploy-config.js";
import { SecretOwnerError, type TenantSecrets } from "../secrets/podman-secret-store.js";
import { SECRET_PURPOSES, secretName, type SecretPurpose } from "../secrets/secret-names.js";
import { belongsToTenant, type TenantRef } from "../secrets/tenant-ref.js";
import type {
  CreatedDatabase,
  DroppedDatabase,
  TenantDatabase,
} from "./database/tenant-database.js";
import {
  type CleanedUp,
  ContainerDiffersError,
  ContainerOwnerError,
  type DeployAdapter,
  DeployError,
  DeployInputError,
  type MigrateResult,
  ServiceStartError,
  type StartedContainer,
  type StartedTenant,
  type TenantRelease,
  type TenantSettings,
} from "./deploy-adapter.js";
import { checkImageVersion } from "./image-version.js";
import type { RemovalGuard } from "./removal-guard.js";
import type { ContainerSpec, PodmanClient, PodmanContainer } from "./podman/podman-client.js";
import { PodmanError, PodmanTimeoutError, PodmanUnavailableError } from "./podman/podman-errors.js";
import {
  containerName,
  migrateContainer,
  REQUIRED_SECRETS,
  serviceContainer,
  SETTINGS_LABEL,
  type SftpSecret,
  TENANT_SERVICES,
  type TenantService,
} from "./tenant-services.js";

/** The Podman calls the adapter needs. */
export type DeployPodman = Pick<
  PodmanClient,
  | "checkHealth"
  | "containerLogs"
  | "createContainer"
  | "imageExists"
  | "inspectContainer"
  | "inspectSecret"
  | "networkExists"
  | "pullImage"
  | "removeContainer"
  | "startContainer"
  | "stopContainer"
  | "waitForExit"
>;

export interface DeployTiming {
  /** How long the services get to become healthy. */
  readonly startTimeoutMs: number;
  /** How long every service must keep running without a restart. */
  readonly stableMs: number;
  readonly pollMs: number;
  readonly migrateTimeoutMs: number;
}

export const DEFAULT_TIMING: DeployTiming = {
  startTimeoutMs: 120_000,
  stableMs: 10_000,
  pollMs: 500,
  migrateTimeoutMs: 10 * 60_000,
};

const MIGRATE_OUTPUT_LINES = 100;

/** Deploys tenants with Podman. */
export class PodmanDeployAdapter implements DeployAdapter {
  constructor(
    private readonly config: DeployConfig | null,
    private readonly appEnv: AppEnv,
    private readonly podman: DeployPodman,
    private readonly secrets: TenantSecrets,
    private readonly database: Pick<TenantDatabase, "create" | "drop">,
    private readonly guard: Pick<RemovalGuard, "check">,
    private readonly timing: DeployTiming = DEFAULT_TIMING,
  ) {}

  createDatabase(tenant: TenantRef): Promise<CreatedDatabase> {
    return this.database.create(tenant);
  }

  dropDatabase(tenant: TenantRef): Promise<DroppedDatabase> {
    return this.database.drop(tenant);
  }

  async runMigrate(tenant: TenantRef, version: string): Promise<MigrateResult> {
    const config = this.#config();
    checkImageVersion(version, this.appEnv);
    const spec = migrateContainer(tenant, config, version);
    await this.#requireSecrets(tenant, ["db-url"]);
    await this.#requireNetwork(config);

    // Left over from a crash. If it still runs, it is changing the database: let it finish.
    const leftover = await this.#findOwn(tenant, spec.name);
    if (leftover) {
      if (leftover.status === "running") await this.#waitForMigrate(leftover.id, spec.name);
      await this.podman.removeContainer(leftover.id);
    }

    await this.#ensureImage(spec.image);
    const id = await this.podman.createContainer(spec);
    await this.podman.startContainer(id);
    const exitCode = await this.#waitForMigrate(id, spec.name);
    const output = await this.#cleanOutput(tenant, await this.podman.containerLogs(id));
    await this.podman.removeContainer(id);

    const newest = /^Schema version: (\S+)$/m.exec(output)?.[1] ?? null;
    return {
      image: spec.image,
      exitCode,
      schemaVersion: exitCode === 0 ? newest : null,
      output: output.trimEnd().split("\n").slice(-MIGRATE_OUTPUT_LINES).join("\n"),
    };
  }

  async start(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant> {
    const { planned, existing } = await this.#plan(tenant, release);
    for (const { spec } of planned) {
      const container = existing.get(spec.name);
      if (container && container.labels[SETTINGS_LABEL] !== spec.labels[SETTINGS_LABEL]) {
        throw new ContainerDiffersError(spec.name);
      }
    }
    await this.#ensureImages(planned);
    return this.#startPlanned(planned, existing);
  }

  async recreateContainers(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant> {
    const { planned, existing } = await this.#plan(tenant, release);
    // Before the old containers go, so a wrong version does not take the tenant offline.
    await this.#ensureImages(planned);
    for (const container of existing.values()) await this.#removeContainer(container);
    return this.#startPlanned(planned, new Map());
  }

  async cleanUp(tenant: TenantRef): Promise<CleanedUp> {
    this.#config();
    await this.guard.check(tenant);

    // Look at everything before removing anything.
    const containers: PodmanContainer[] = [];
    for (const name of containerNames(tenant)) {
      const container = await this.#findOwn(tenant, name);
      if (container) containers.push(container);
    }
    const secrets: string[] = [];
    for (const purpose of SECRET_PURPOSES) {
      if (await this.#hasSecret(tenant, purpose)) secrets.push(secretName(tenant, purpose));
    }

    for (const container of containers) await this.#removeContainer(container);
    const database = await this.database.drop(tenant);
    // Last: after a crash, the next run or a new attempt can still use them.
    const store = this.secrets.forTenant(tenant);
    for (const name of secrets) await store.delete(name);
    return { containers: containers.map((c) => c.name), database, secrets };
  }

  /** Checks the release and everything it needs, and changes nothing. */
  async #plan(tenant: TenantRef, release: TenantRelease): Promise<Plan> {
    const config = this.#config();
    checkImageVersion(release.version, this.appEnv);
    checkSettings(release.settings);
    const sftp = await this.#requireStartSecrets(tenant);
    await this.#requireNetwork(config);
    const planned = TENANT_SERVICES.map((service) => ({
      service,
      spec: serviceContainer(tenant, service, config, release.version, release.settings, sftp),
    }));

    const existing = new Map<string, PodmanContainer>();
    for (const { spec } of planned) {
      const container = await this.#findOwn(tenant, spec.name);
      if (container) existing.set(spec.name, container);
    }
    return { planned, existing };
  }

  async #ensureImages(planned: Plan["planned"]): Promise<void> {
    for (const image of new Set(planned.map(({ spec }) => spec.image))) {
      await this.#ensureImage(image);
    }
  }

  /** Creates what is missing, starts what is not running, and waits until all of it works. */
  async #startPlanned(
    planned: Plan["planned"],
    existing: Plan["existing"],
  ): Promise<StartedTenant> {
    const containers: StartedContainer[] = [];
    const watched: Watched[] = [];
    for (const { service, spec } of planned) {
      const found = existing.get(spec.name);
      const id = found?.id ?? (await this.podman.createContainer(spec));
      watched.push({ service, spec, id, restarts: found?.restartCount ?? 0 });
    }
    for (const { service, spec, id } of watched) {
      const found = existing.get(spec.name);
      const running = found?.status === "running";
      if (!running) await this.podman.startContainer(id);
      const result = running ? "kept" : found ? "started" : "created";
      containers.push({ service: service.key, container: spec.name, result });
    }
    await this.#waitUntilWorking(watched);
    return { image: planned[0]!.spec.image, containers };
  }

  /** Gives the app time to finish its work, then removes the container that was checked. */
  async #removeContainer(container: PodmanContainer): Promise<void> {
    await this.podman.stopContainer(container.id);
    await this.podman.removeContainer(container.id);
  }

  #config(): DeployConfig {
    if (!this.config) throw new DeployNotConfiguredError();
    return this.config;
  }

  /**
   * Waits until every service with a health check is healthy, and all of them have then kept
   * running for a while. A restart counts as a failure: with the restart policy "always", a
   * crashing container looks "running" most of the time.
   */
  async #waitUntilWorking(watched: Watched[]): Promise<void> {
    const deadline = Date.now() + this.timing.startTimeoutMs;
    let goodSince: number | null = null;
    for (;;) {
      let problem: ServiceStartError | null = null;
      for (const item of watched) problem ??= await this.#problemWith(item);

      const now = Date.now();
      if (problem) goodSince = null;
      else goodSince ??= now;
      if (goodSince !== null && now - goodSince >= this.timing.stableMs) return;
      // Once they work, the time to prove it does not count against them.
      if (problem && now >= deadline) throw problem;
      await sleep(this.timing.pollMs);
    }
  }

  /** What is still wrong with a service, or null. Throws if waiting longer cannot help. */
  async #problemWith(item: Watched): Promise<ServiceStartError | null> {
    const { service, spec, id } = item;
    const failure = (problem: string) => new ServiceStartError(service.key, spec.name, problem);

    const container = await this.podman.inspectContainer(id);
    if (!container) throw failure("its container was removed");
    if (container.restartCount > item.restarts) throw failure("it stopped and was restarted");
    // Podman counts from 0 again when a stopped container is started.
    item.restarts = container.restartCount;
    if (container.status !== "running") return failure("it is not running");
    if (!service.healthCheck) return null;
    return (await this.#isHealthy(id)) ? null : failure("it did not become healthy in time");
  }

  async #isHealthy(id: string): Promise<boolean> {
    try {
      return (await this.podman.checkHealth(id)) === "healthy";
    } catch (error) {
      if (error instanceof PodmanUnavailableError || error instanceof PodmanTimeoutError) {
        throw error;
      }
      // Podman cannot run the check while the container is between two states.
      if (error instanceof PodmanError) return false;
      throw error;
    }
  }

  async #waitForMigrate(id: string, name: string): Promise<number> {
    try {
      return await this.podman.waitForExit(id, this.timing.migrateTimeoutMs);
    } catch (error) {
      if (!(error instanceof PodmanTimeoutError)) throw error;
      // Stopping it could leave a migration half done.
      throw new DeployError(
        `The migrate command is still running after ${this.timing.migrateTimeoutMs / 1000} seconds. It was not stopped: see container ${name}`,
      );
    }
  }

  /** The tenant removes its URL and password from this output itself. This is a second net. */
  async #cleanOutput(tenant: TenantRef, output: string): Promise<string> {
    const url = await this.secrets.forTenant(tenant).get(secretName(tenant, "db-url"));
    let clean = output.replaceAll(url, "[redacted]");
    const password = URL.canParse(url) ? new URL(url).password : "";
    if (password) clean = clean.replaceAll(password, "[redacted]");
    return clean;
  }

  /** The tenant's container, or null. Refuses one that is not the tenant's. */
  async #findOwn(tenant: TenantRef, name: string): Promise<PodmanContainer | null> {
    const container = await this.podman.inspectContainer(name);
    if (container && !belongsToTenant(container.labels, tenant)) {
      throw new ContainerOwnerError(name);
    }
    return container;
  }

  async #hasSecret(tenant: TenantRef, purpose: SecretPurpose): Promise<boolean> {
    const name = secretName(tenant, purpose);
    const secret = await this.podman.inspectSecret(name);
    if (secret && !belongsToTenant(secret.labels, tenant)) throw new SecretOwnerError(name);
    return secret !== null;
  }

  async #requireSecrets(tenant: TenantRef, purposes: readonly SecretPurpose[]): Promise<void> {
    const missing: string[] = [];
    for (const purpose of purposes) {
      if (!(await this.#hasSecret(tenant, purpose))) missing.push(secretName(tenant, purpose));
    }
    if (missing.length > 0) throw new DeployInputError(`Missing secrets: ${missing.join(", ")}`);
  }

  /** All secrets the services need. Returns which SFTP secret this tenant uses. */
  async #requireStartSecrets(tenant: TenantRef): Promise<SftpSecret> {
    await this.#requireSecrets(tenant, REQUIRED_SECRETS);
    const key = await this.#hasSecret(tenant, "sftp-key");
    const password = await this.#hasSecret(tenant, "sftp-password");
    if (key === password) {
      const names = `${secretName(tenant, "sftp-key")} or ${secretName(tenant, "sftp-password")}`;
      const problem = key ? "both exist" : "neither exists";
      throw new DeployInputError(`Exactly one of ${names} is needed, but ${problem}`);
    }
    return key ? "sftp-key" : "sftp-password";
  }

  async #requireNetwork(config: DeployConfig): Promise<void> {
    if (await this.podman.networkExists(config.tenantNetwork)) return;
    throw new DeployInputError(`The Podman network ${config.tenantNetwork} does not exist`);
  }

  /** Uses the image on this machine if there is one, and downloads it otherwise. */
  async #ensureImage(image: string): Promise<void> {
    if (!(await this.podman.imageExists(image))) await this.podman.pullImage(image);
  }
}

interface Plan {
  readonly planned: readonly { readonly service: TenantService; readonly spec: ContainerSpec }[];
  /** The tenant's containers that exist already, by name. */
  readonly existing: ReadonlyMap<string, PodmanContainer>;
}

interface Watched {
  readonly service: TenantService;
  readonly spec: ContainerSpec;
  readonly id: string;
  /** The restart count to compare with. */
  restarts: number;
}

/** Checks the plain settings the way the tenant app does, so a mistake shows before a start. */
function checkSettings(settings: TenantSettings): void {
  const problems: string[] = [];
  const url = URL.canParse(settings.appUrl) ? new URL(settings.appUrl) : null;
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    problems.push("appUrl must be an http or https URL");
  } else if (url.username || url.password) problems.push("appUrl must not hold a login");
  for (const name of ["sftpHost", "sftpUser"] as const) {
    if (!/^[\x21-\x7e]+$/.test(settings[name])) {
      problems.push(`${name} must be plain text without spaces`);
    }
  }
  if (problems.length > 0) throw new DeployInputError(problems.join("; "));
}

/** Every container name a tenant can have. */
export function containerNames(tenant: TenantRef): string[] {
  return [...TENANT_SERVICES.map((s) => s.key), "migrate"].map((key) => containerName(tenant, key));
}
