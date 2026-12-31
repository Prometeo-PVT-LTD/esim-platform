import { z } from "zod";
import type { FormPurpose } from "../secrets/secret-names.js";

/**
 * The one call from the API to the worker: store or replace a secret from the new-tenant form.
 * HTTP over a Unix socket that only those two share. Loaded by both sides.
 */
export const FORM_SECRET_PATH = "/form-secret";
export const WORKER_KEY_HEADER = "x-worker-call-key";

export interface FormSecretRequest {
  readonly tenantId: string;
  readonly slug: string;
  readonly purpose: FormPurpose;
  /** The secret itself. Never logged, stored in the database or repeated in an answer. */
  readonly value: string;
}

/**
 * The name the worker gives this secret. For the API, which must not load the secrets module:
 * a test checks that both make the same name.
 */
export function formSecretName(slug: string, purpose: FormPurpose): string {
  return `strata-${slug}-${purpose}`;
}

export const formSecretResultSchema = z.strictObject({
  /** The secret's name, for example "strata-demo-yesim-token". */
  name: z.string(),
  /** "replaced": the secret was there already, from this tenant or from an unfinished form. */
  result: z.enum(["created", "replaced"]),
  /** The SFTP secret of the other kind that was removed: a tenant has a key or a password. */
  removed: z.string().nullable(),
});

/** What was done. Safe to log and to audit: names only. */
export type FormSecretResult = Readonly<z.output<typeof formSecretResultSchema>>;
