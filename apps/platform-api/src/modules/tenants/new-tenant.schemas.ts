import { z } from "zod";
import { lineSchema } from "../../core/http/text-schema.js";
import { isPublicHost } from "../../core/public-address.js";
import { sshKeyProblem } from "../../core/ssh-private-key.js";
import { RESERVED_SLUGS } from "./reserved-slugs.js";
import { tenantResponseSchema } from "./tenants.schemas.js";

// The new-tenant form (Development Reference 5.1). The messages never repeat a value.

const SLUG = /^[a-z][a-z0-9]{2,31}$/;

/** Spaces around it come from copying, so they are removed. It is sent in a URL. */
export const yesimToken = z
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
  .superRefine((text, context) => {
    const message = sshKeyProblem(text);
    if (message) context.addIssue({ code: "custom", message });
  })
  .transform((text) => `${text}\n`);

/** The SFTP login. Exactly one of the password and the key: see oneSftpLogin. */
export const sftpFields = {
  /** Always port 22. The name is not looked up here: the worker does that when it connects. */
  sftpHost: z
    .string()
    .trim()
    .toLowerCase()
    .max(253)
    .refine(
      isPublicHost,
      "Must be a full host name such as sftp.example.com, or an IPv4 address, on the public internet",
    ),
  sftpUsername: lineSchema(200),
  sftpPassword: sftpPassword.optional(),
  sftpKey: sftpKey.optional(),
};
export const SFTP_LOGIN_MESSAGE = "Send either sftpPassword or sftpKey, and not both";
export const oneSftpLogin = (form: { sftpPassword?: string; sftpKey?: string }): boolean =>
  (form.sftpPassword === undefined) !== (form.sftpKey === undefined);

const formFields = {
  name: lineSchema(200),
  slug: z
    .string()
    .regex(SLUG, "Must be 3 to 32 lowercase letters and digits, starting with a letter")
    .refine((slug) => !RESERVED_SLUGS.has(slug), "This slug is reserved and cannot be used"),
  /** The customer's contact person. */
  ownerName: lineSchema(200),
  /** The first admin of the tenant's app. */
  ownerEmail: z.email().max(254),
  planId: z.uuid(),
  yesimToken,
  ...sftpFields,
};

export const newTenantSchema = z
  .strictObject(formFields)
  .refine(oneSftpLogin, { message: SFTP_LOGIN_MESSAGE });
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
