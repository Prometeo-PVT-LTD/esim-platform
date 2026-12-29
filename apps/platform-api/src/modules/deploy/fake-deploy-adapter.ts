import { secretName } from "../secrets/secret-names.js";
import type { TenantRef } from "../secrets/tenant-ref.js";
import {
  type CreatedDatabase,
  databaseName,
  type DroppedDatabase,
} from "./database/tenant-database.js";
import {
  type CleanedUp,
  ContainerDiffersError,
  type DeployAdapter,
  type MigrateResult,
  type StartedTenant,
  type TenantRelease,
} from "./deploy-adapter.js";
import { checkImageVersion } from "./image-version.js";
import { containerName, TENANT_SERVICES } from "./tenant-services.js";

type Action = keyof DeployAdapter;

/**
 * For tests of code that uses the adapter: remembers what exists, and changes nothing.
 * Repeated actions answer as the real adapter does. Use failNext to test a failure.
 */
export class FakeDeployAdapter implements DeployAdapter {
  /** Every call in order, for example "start demo". */
  readonly calls: string[] = [];
  readonly databases = new Set<string>();
  /** The running tenants by slug, with a text of their version and settings. */
  readonly running = new Map<string, string>();
  readonly #failures = new Map<Action, Error>();
  readonly #migrated: Partial<MigrateResult>;

  /** Give a migrate result to test, for example, a failed migration. */
  constructor(migrated: Partial<MigrateResult> = {}) {
    this.#migrated = migrated;
  }

  /** The next call of this action fails with this error. The one after it works again. */
  failNext(action: Action, error: Error): void {
    this.#failures.set(action, error);
  }

  async createDatabase(tenant: TenantRef): Promise<CreatedDatabase> {
    this.#call("createDatabase", tenant);
    const result = this.databases.has(tenant.slug) ? "kept" : "created";
    this.databases.add(tenant.slug);
    return {
      host: "fake-postgres",
      port: 5432,
      database: databaseName(tenant),
      secretName: secretName(tenant, "db-url"),
      secret: result,
      user: result,
      databaseResult: result,
    };
  }

  async dropDatabase(tenant: TenantRef): Promise<DroppedDatabase> {
    this.#call("dropDatabase", tenant);
    const removed = this.databases.delete(tenant.slug);
    return { database: databaseName(tenant), databaseRemoved: removed, userRemoved: removed };
  }

  async runMigrate(tenant: TenantRef, version: string): Promise<MigrateResult> {
    this.#call("runMigrate", tenant);
    checkImageVersion(version, "development");
    const schemaVersion = "20260101000000_fake";
    return {
      image: `fake/esim-tenant-api:${version}`,
      exitCode: 0,
      schemaVersion,
      output: `Schema version: ${schemaVersion}`,
      ...this.#migrated,
    };
  }

  async start(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant> {
    this.#call("start", tenant);
    checkImageVersion(release.version, "development");
    const wanted = JSON.stringify(release);
    const current = this.running.get(tenant.slug);
    if (current !== undefined && current !== wanted) {
      throw new ContainerDiffersError(containerName(tenant, "api"));
    }
    this.running.set(tenant.slug, wanted);
    return started(tenant, release, current === undefined ? "created" : "kept");
  }

  async recreateContainers(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant> {
    this.#call("recreateContainers", tenant);
    checkImageVersion(release.version, "development");
    this.running.set(tenant.slug, JSON.stringify(release));
    return started(tenant, release, "created");
  }

  async cleanUp(tenant: TenantRef): Promise<CleanedUp> {
    this.#call("cleanUp", tenant);
    const ran = this.running.delete(tenant.slug);
    const removed = this.databases.delete(tenant.slug);
    return {
      containers: ran ? TENANT_SERVICES.map(({ key }) => containerName(tenant, key)) : [],
      database: { database: databaseName(tenant), databaseRemoved: removed, userRemoved: removed },
      secrets: removed ? [secretName(tenant, "db-url")] : [],
    };
  }

  #call(action: Action, tenant: TenantRef): void {
    this.calls.push(`${action} ${tenant.slug}`);
    const failure = this.#failures.get(action);
    this.#failures.delete(action);
    if (failure) throw failure;
  }
}

function started(
  tenant: TenantRef,
  release: TenantRelease,
  result: "created" | "kept",
): StartedTenant {
  return {
    image: `fake/esim-tenant-api:${release.version}`,
    containers: TENANT_SERVICES.map(({ key }) => ({
      service: key,
      container: containerName(tenant, key),
      result,
    })),
  };
}
