import { createHash, createPublicKey, randomBytes } from "node:crypto";
import type { SecretStore } from "../../core/secrets/secret-store.js";
import {
  SecretExistsError,
  SecretNotFoundError,
  type TenantSecrets,
} from "./podman-secret-store.js";
import { secretName, type SecretPurpose } from "./secret-names.js";
import type { TenantRef } from "./tenant-ref.js";

/** What happened to one secret. Safe to log: it never holds the value. */
export interface SecretResult {
  readonly name: string;
  /** "updated" means running containers still have the old value until they are recreated. */
  readonly result: "created" | "updated" | "kept";
}

/** The service key: 32 random bytes in base64url (43 characters). */
export function newServiceKey(): string {
  return randomBytes(32).toString("base64url");
}

/** What the tenant gets instead of the service key: its SHA-256 in lowercase hex. */
export function serviceKeyHash(serviceKey: string): string {
  return createHash("sha256").update(serviceKey).digest("hex");
}

/** A tenant's JWT signing key: 32 random bytes in hex. */
export function newJwtSigningKey(): string {
  return randomBytes(32).toString("hex");
}

/** The public half of an Ed25519 private key, in SPKI PEM. */
export function publicKeyPem(privateKeyPem: string): string {
  try {
    return createPublicKey(privateKeyPem).export({ format: "pem", type: "spki" }).toString();
  } catch {
    // The original error could quote the key.
    throw new Error("SUPPORT_TOKEN_SIGNING_KEY: cannot work out its public key");
  }
}

/**
 * Makes the tenant secrets that nobody types in. The database URL is made with the
 * database, and the Yesim token and SFTP login come from the new-tenant form.
 */
export class TenantSecretValues {
  constructor(
    private readonly tenantSecrets: TenantSecrets,
    private readonly platformSecrets: SecretStore,
  ) {}

  /**
   * Creates the service key, its hash, the JWT signing key and the platform's public key.
   * Safe to repeat: random values are kept, and the two that are worked out from another
   * key are corrected if they no longer match it.
   */
  async ensure(tenant: TenantRef): Promise<SecretResult[]> {
    const store = this.tenantSecrets.forTenant(tenant);
    const supportKey = await this.platformSecrets.get("SUPPORT_TOKEN_SIGNING_KEY");

    // The key is stored first and the hash comes from the stored key, so a crash between
    // the two can never leave a hash that belongs to another key.
    const serviceKey = await keepOrCreate(store, tenant, "service-key", newServiceKey);
    const hash = serviceKeyHash(await store.get(serviceKey.name));
    return [
      serviceKey,
      await matchValue(store, tenant, "service-key-hash", hash),
      await keepOrCreate(store, tenant, "jwt-signing-key", newJwtSigningKey),
      await matchValue(store, tenant, "platform-public-key", publicKeyPem(supportKey)),
    ];
  }
}

async function read(store: SecretStore, name: string): Promise<string | null> {
  try {
    return await store.get(name);
  } catch (error) {
    if (error instanceof SecretNotFoundError) return null;
    throw error;
  }
}

async function keepOrCreate(
  store: SecretStore,
  tenant: TenantRef,
  purpose: SecretPurpose,
  create: () => string,
): Promise<SecretResult> {
  const name = secretName(tenant, purpose);
  if ((await read(store, name)) !== null) return { name, result: "kept" };
  try {
    await store.put(name, create());
    return { name, result: "created" };
  } catch (error) {
    if (error instanceof SecretExistsError) return { name, result: "kept" };
    throw error;
  }
}

async function matchValue(
  store: SecretStore,
  tenant: TenantRef,
  purpose: SecretPurpose,
  value: string,
): Promise<SecretResult> {
  const name = secretName(tenant, purpose);
  const current = await read(store, name);
  if (current === value) return { name, result: "kept" };
  if (current === null) await store.put(name, value);
  else await store.rotate(name, value);
  return { name, result: current === null ? "created" : "updated" };
}
