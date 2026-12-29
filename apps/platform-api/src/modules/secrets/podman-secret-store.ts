import type { SecretStore } from "../../core/secrets/secret-store.js";
import type { PodmanClient, PodmanSecret } from "../deploy/podman/podman-client.js";
import { PodmanError } from "../deploy/podman/podman-errors.js";
import { secretNames } from "./secret-names.js";
import { belongsToTenant, tenantLabels, type TenantRef } from "./tenant-ref.js";

/** Podman refuses secrets of this size or more. */
const MAX_BYTES = 512_000;

/** The calls the store needs. PodmanClient has them; tests use one that keeps them in memory. */
export type SecretBackend = Pick<
  PodmanClient,
  "createSecret" | "replaceSecret" | "inspectSecret" | "readSecretValue" | "removeSecret"
>;

/** Nest injection token for TenantSecrets. */
export const TENANT_SECRETS = Symbol("TENANT_SECRETS");

/** Gives the secret store of one tenant. */
export interface TenantSecrets {
  forTenant(tenant: TenantRef): SecretStore;
}

/** A problem with a tenant secret. Names the secret, never its value. */
export class TenantSecretError extends Error {
  override readonly name: string = "TenantSecretError";

  constructor(
    readonly secret: string,
    problem: string,
  ) {
    super(`Secret ${secret}: ${problem}`);
  }
}

export class SecretNotFoundError extends TenantSecretError {
  override readonly name = "SecretNotFoundError";

  constructor(secret: string) {
    super(secret, "does not exist");
  }
}

export class SecretExistsError extends TenantSecretError {
  override readonly name = "SecretExistsError";

  constructor(secret: string) {
    super(secret, "already exists");
  }
}

/** A secret has the right name but not this tenant's labels, so it is left alone. */
export class SecretOwnerError extends TenantSecretError {
  override readonly name = "SecretOwnerError";

  constructor(secret: string) {
    super(secret, "is not labelled as belonging to this tenant, so it was not used or changed");
  }
}

/**
 * One tenant's secrets, kept in Podman. It only accepts that tenant's own secret names, and
 * checks the labels before it reads, changes or removes anything.
 */
export class PodmanSecretStore implements SecretStore {
  readonly #names: ReadonlySet<string>;

  constructor(
    private readonly backend: SecretBackend,
    private readonly tenant: TenantRef,
  ) {
    this.#names = new Set(secretNames(tenant));
  }

  async get(name: string): Promise<string> {
    const secret = await this.#findExisting(name);
    // By id, so a secret that took over the name after the check is never read.
    const value = await this.backend.readSecretValue(secret.id);
    if (value === null) throw new SecretNotFoundError(name);
    return value;
  }

  /** Fails if the secret exists. */
  async put(name: string, value: string): Promise<void> {
    checkValue(name, value);
    if (await this.#find(name)) throw new SecretExistsError(name);
    try {
      await this.backend.createSecret(name, value, tenantLabels(this.tenant));
    } catch (error) {
      // Podman answers 500 when the name was taken after our check.
      if (error instanceof PodmanError && error.status === 500 && (await this.#find(name))) {
        throw new SecretExistsError(name);
      }
      throw error;
    }
  }

  /** Fails if the secret does not exist. Running containers keep the old value. */
  async rotate(name: string, value: string): Promise<void> {
    checkValue(name, value);
    await this.#findExisting(name);
    await this.backend.replaceSecret(name, value, tenantLabels(this.tenant));
  }

  /** Does nothing if the secret does not exist. */
  async delete(name: string): Promise<void> {
    const secret = await this.#find(name);
    if (secret) await this.backend.removeSecret(secret.id);
  }

  async #findExisting(name: string): Promise<PodmanSecret> {
    const secret = await this.#find(name);
    if (!secret) throw new SecretNotFoundError(name);
    return secret;
  }

  /** The secret, or null. Refuses a name or a secret that is not this tenant's. */
  async #find(name: string): Promise<PodmanSecret | null> {
    if (!this.#names.has(name)) {
      throw new TenantSecretError(name, `is not a secret name of tenant ${this.tenant.slug}`);
    }
    const secret = await this.backend.inspectSecret(name);
    if (secret && !belongsToTenant(secret.labels, this.tenant)) throw new SecretOwnerError(name);
    return secret;
  }
}

function checkValue(name: string, value: string): void {
  // The tenant app treats a file with only spaces as empty and does not start.
  if (value.trim() === "") throw new TenantSecretError(name, "the value is empty");
  if (Buffer.byteLength(value) >= MAX_BYTES) {
    throw new TenantSecretError(name, `the value must be smaller than ${MAX_BYTES} bytes`);
  }
}

/** Tenant secrets kept in Podman, or in any backend with the same calls. */
export class PodmanTenantSecrets implements TenantSecrets {
  constructor(private readonly backend: SecretBackend) {}

  forTenant(tenant: TenantRef): SecretStore {
    return new PodmanSecretStore(this.backend, tenant);
  }
}
