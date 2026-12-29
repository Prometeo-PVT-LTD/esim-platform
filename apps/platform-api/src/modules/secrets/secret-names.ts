import type { TenantRef } from "./tenant-ref.js";

/** What a tenant secret is for. A tenant has either sftp-key or sftp-password. */
export const SECRET_PURPOSES = [
  "db-url",
  "yesim-token",
  "sftp-key",
  "sftp-password",
  "jwt-signing-key",
  "platform-public-key",
  // The platform's own copy, for calling the tenant. Never given to a tenant container.
  "service-key",
  "service-key-hash",
] as const;

export type SecretPurpose = (typeof SECRET_PURPOSES)[number];

/** The secret's name, e.g. "strata-demo-db-url". This is what *_secret_ref columns hold. */
export function secretName(tenant: TenantRef, purpose: SecretPurpose): string {
  return `strata-${tenant.slug}-${purpose}`;
}

/** Every name this tenant's secrets can have. */
export function secretNames(tenant: TenantRef): string[] {
  return SECRET_PURPOSES.map((purpose) => secretName(tenant, purpose));
}
