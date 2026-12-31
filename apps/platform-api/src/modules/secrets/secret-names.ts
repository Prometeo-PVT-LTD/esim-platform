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

/** The purposes staff fill in on the new-tenant form. The worker makes all the others. */
export const FORM_PURPOSES = [
  "yesim-token",
  "sftp-key",
  "sftp-password",
] as const satisfies readonly (typeof SECRET_PURPOSES)[number][];
export type FormPurpose = (typeof FORM_PURPOSES)[number];

const FORM_SECRET = new RegExp(`^strata-([a-z][a-z0-9]{2,31})-(?:${FORM_PURPOSES.join("|")})$`);

/** The slug in the name of a secret from the form. Null for any other name. */
export function formSecretSlug(name: string): string | null {
  return FORM_SECRET.exec(name)?.[1] ?? null;
}

export type SecretPurpose = (typeof SECRET_PURPOSES)[number];

/** The secret's name, e.g. "strata-demo-db-url". This is what *_secret_ref columns hold. */
export function secretName(tenant: TenantRef, purpose: SecretPurpose): string {
  return `strata-${tenant.slug}-${purpose}`;
}

/** Every name this tenant's secrets can have. */
export function secretNames(tenant: TenantRef): string[] {
  return SECRET_PURPOSES.map((purpose) => secretName(tenant, purpose));
}
