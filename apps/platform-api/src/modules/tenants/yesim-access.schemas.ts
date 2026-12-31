import { z } from "zod";
import { oneSftpLogin, SFTP_LOGIN_MESSAGE, sftpFields, yesimToken } from "./new-tenant.schemas.js";

// Replacing the Yesim token or the SFTP login of a tenant that is not live yet. The same checks
// as the new-tenant form. The messages never repeat a value.

export const yesimTokenSchema = z.strictObject({ yesimToken });
export type YesimTokenForm = z.infer<typeof yesimTokenSchema>;

const loginFields = {
  ...sftpFields,
  /**
   * Only to accept another host key: the exact new fingerprint, confirmed with Yesim. Without it
   * the saved one stays.
   */
  sftpHostKeyFingerprint: z
    .string()
    .trim()
    .regex(
      /^SHA256:[A-Za-z0-9+/]{43}$/,
      'Must be the exact fingerprint: "SHA256:" and 43 characters',
    )
    .optional(),
};

export const sftpLoginSchema = z
  .strictObject(loginFields)
  .refine(oneSftpLogin, { message: SFTP_LOGIN_MESSAGE });
export type SftpLoginForm = z.infer<typeof sftpLoginSchema>;

/** The same for the API documentation, which cannot show the clean-up of the key. */
export const sftpLoginDocSchema = z.strictObject({
  ...loginFields,
  sftpHost: z.string().max(253),
  sftpKey: z.string().max(16_000).optional(),
});

export const yesimAccessResponseSchema = z.object({
  /** The stopped job. Resume it to check and use the new one. */
  provisioningJobId: z.uuid(),
});
