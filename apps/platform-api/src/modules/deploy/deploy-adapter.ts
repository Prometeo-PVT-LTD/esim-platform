import type { TenantRef } from "../secrets/tenant-ref.js";
import type { CreatedDatabase, DroppedDatabase } from "./database/tenant-database.js";

/** Nest injection token for the DeployAdapter. */
export const DEPLOY_ADAPTER = Symbol("DEPLOY_ADAPTER");

/** The tenant's plain settings. They are visible in the container's details: never a secret. */
export interface TenantSettings {
  /** Address of the tenant's web app. */
  readonly appUrl: string;
  readonly sftpHost: string;
  readonly sftpUser: string;
}

export interface TenantRelease {
  /** v1.2.3 or a 7-character commit hash. In development also "dev" and "latest". */
  readonly version: string;
  readonly settings: TenantSettings;
}

export interface StartedContainer {
  /** For example "api". */
  readonly service: string;
  readonly container: string;
  /** "kept" means it was already running. */
  readonly result: "created" | "started" | "kept";
}

export interface StartedTenant {
  readonly image: string;
  readonly containers: readonly StartedContainer[];
}

/** What a clean-up removed. Empty and false when it was already gone. */
export interface CleanedUp {
  readonly containers: readonly string[];
  readonly database: DroppedDatabase;
  /** The names of the removed secrets. */
  readonly secrets: readonly string[];
}

export interface MigrateResult {
  readonly image: string;
  readonly exitCode: number;
  /** The newest applied migration. Null if the command failed. */
  readonly schemaVersion: string | null;
  /** The last lines the command wrote, without the database URL and password. */
  readonly output: string;
}

/**
 * Carries out the steps of deploying one tenant. It decides nothing about when, and writes
 * no audit rows: its callers do. Every action can be repeated, touches only what is marked as
 * this tenant's, and returns only what is safe to log.
 */
export interface DeployAdapter {
  /** Creates the tenant's database, its user and the db-url secret. */
  createDatabase(tenant: TenantRef): Promise<CreatedDatabase>;
  /** Drops them again, except the secret. Only for a tenant that never went live. */
  dropDatabase(tenant: TenantRef): Promise<DroppedDatabase>;
  /**
   * Applies the migrations of this image version in a one-off container. A failed command is
   * a result, not an error: check exitCode. Run it before start, because the tenant app
   * refuses to start while a migration is missing.
   */
  runMigrate(tenant: TenantRef, version: string): Promise<MigrateResult>;
  /**
   * Starts the tenant's containers and waits until they work. If they do not, it fails and
   * leaves them there so their logs can be read. Containers that exist with another version
   * or other settings are not changed: that also fails.
   */
  start(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant>;
  /**
   * Replaces the tenant's containers with new ones, then waits as start does. Needed after a
   * secret changed, because containers keep the old value, and for another version or other
   * settings. Everything that can be checked is checked before the old ones are removed. The
   * tenant is offline in between.
   */
  recreateContainers(tenant: TenantRef, release: TenantRelease): Promise<StartedTenant>;
  /**
   * Removes the tenant's containers, database, user and secrets, in that order. Only for a
   * tenant that never went live.
   */
  cleanUp(tenant: TenantRef): Promise<CleanedUp>;
}

/** A deploy action that could not be done. Never includes a secret value. */
export class DeployError extends Error {
  override readonly name: string = "DeployError";
}

/** The input is wrong or incomplete. Nothing was changed. */
export class DeployInputError extends DeployError {
  override readonly name = "DeployInputError";
}

/** A container has the right name but is not this tenant's, so it is left alone. */
export class ContainerOwnerError extends DeployError {
  override readonly name = "ContainerOwnerError";

  constructor(readonly container: string) {
    super(
      `Container ${container} is not labelled as belonging to this tenant. Nothing was changed`,
    );
  }
}

/** A container exists with another version or other settings. */
export class ContainerDiffersError extends DeployError {
  override readonly name = "ContainerDiffersError";

  constructor(readonly container: string) {
    super(
      `Container ${container} exists with another version or other settings. Recreate the containers instead`,
    );
  }
}

/** A service did not start properly. Its container is still there, for its logs. */
export class ServiceStartError extends DeployError {
  override readonly name = "ServiceStartError";

  constructor(
    readonly service: string,
    readonly container: string,
    problem: string,
  ) {
    super(
      `The ${service} service did not start: ${problem}. See the logs of container ${container}`,
    );
  }
}
