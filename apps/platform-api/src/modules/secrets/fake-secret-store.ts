import { randomUUID } from "node:crypto";
import type { Labels, PodmanSecret } from "../deploy/podman/podman-client.js";
import { PodmanError } from "../deploy/podman/podman-errors.js";
import { PodmanTenantSecrets, type SecretBackend } from "./podman-secret-store.js";

/**
 * For tests: keeps secrets in memory and answers as Podman does. The store on top is the
 * real one, so its rules cannot differ between the fake and Podman.
 */
export class InMemorySecretBackend implements SecretBackend {
  readonly #secrets = new Map<string, PodmanSecret & { readonly value: string }>();

  /** The names of the stored secrets, in alphabetical order. */
  names(): string[] {
    return [...this.#secrets.keys()].sort();
  }

  async createSecret(name: string, value: string, labels: Labels): Promise<void> {
    if (this.#secrets.has(name)) {
      throw new PodmanError("create", `secret ${name}`, "Podman answered with HTTP 500", 500);
    }
    this.#secrets.set(name, {
      id: randomUUID(),
      name,
      labels: { ...labels },
      changedAt: new Date(),
      value,
    });
  }

  async replaceSecret(name: string, value: string, labels: Labels): Promise<void> {
    this.#secrets.delete(name);
    await this.createSecret(name, value, labels);
  }

  async inspectSecret(nameOrId: string): Promise<PodmanSecret | null> {
    const found = this.#find(nameOrId);
    if (!found) return null;
    const { id, name, labels, changedAt } = found;
    return { id, name, labels, changedAt };
  }

  async readSecretValue(nameOrId: string): Promise<string | null> {
    return this.#find(nameOrId)?.value ?? null;
  }

  async removeSecret(nameOrId: string): Promise<void> {
    const found = this.#find(nameOrId);
    if (found) this.#secrets.delete(found.name);
  }

  #find(nameOrId: string) {
    return (
      this.#secrets.get(nameOrId) ?? [...this.#secrets.values()].find((s) => s.id === nameOrId)
    );
  }
}

/** For tests: tenant secrets in memory. */
export class FakeTenantSecrets extends PodmanTenantSecrets {
  constructor(readonly memory = new InMemorySecretBackend()) {
    super(memory);
  }
}
