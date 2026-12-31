import { z } from "zod";
import { lineSchema } from "../../core/http/text-schema.js";
import { tenantResponseSchema } from "./tenants.schemas.js";

// The new-tenant form (Development Reference 5.1). The messages never repeat a value.

const SLUG = /^[a-z][a-z0-9]{2,31}$/;
/** The whole key in PEM, on lines of plain text. */
const PRIVATE_KEY =
  /^-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----\n[\x20-\x7e\n]+\n-----END \1-----$/;

/** Spaces around it come from copying, so they are removed. It is sent in a URL. */
const yesimToken = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .regex(/^[\x21-\x7e]*$/, "Must be plain characters without spaces");

/** Used exactly as typed: a space can be part of it. */
const sftpPassword = z
  .string()
  .min(1)
  .max(1000)
  .refine((text) => text.trim() !== "", "Must not be empty")
  .refine((text) => !/[\p{Cc}\p{Cs}]/u.test(text), "Contains a character that is not allowed");

/** Saved with "\n" line ends and one at the end, as SSH programs expect. */
const sftpKey = z
  .string()
  .max(16_000)
  .transform((text) => text.replace(/\r\n?/g, "\n").trim())
  .pipe(z.string().regex(PRIVATE_KEY, "Must be a private key in PEM or OpenSSH format"))
  .transform((text) => `${text}\n`);

const formFields = {
  name: lineSchema(200),
  slug: z
    .string()
    .regex(SLUG, "Must be 3 to 32 lowercase letters and digits, starting with a letter"),
  /** The customer's contact person. */
  ownerName: lineSchema(200),
  /** The first admin of the tenant's app. */
  ownerEmail: z.email().max(254),
  planId: z.uuid(),
  yesimToken,
  sftpHost: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .pipe(z.union([z.hostname(), z.ipv4()], "Must be a host name or an IPv4 address")),
  sftpUsername: lineSchema(200),
  sftpPassword: sftpPassword.optional(),
  sftpKey: sftpKey.optional(),
};

export const newTenantSchema = z
  .strictObject(formFields)
  .refine((form) => (form.sftpPassword === undefined) !== (form.sftpKey === undefined), {
    message: "Send either sftpPassword or sftpKey, and not both",
  });
export type NewTenantForm = z.infer<typeof newTenantSchema>;

/** The same for the API documentation, which cannot show the clean-up of the key. */
export const newTenantDocSchema = z.strictObject({
  ...formFields,
  sftpHost: z.string().max(253),
  sftpKey: z.string().max(16_000).optional(),
});

export const newTenantResponseSchema = z.object({
  tenant: tenantResponseSchema,
  /** The job that sets the tenant up. */
  provisioningJobId: z.uuid(),
});
