import { z } from "zod";

// Request and response shapes of the /auth endpoints. The limits only stop absurd input;
// the password rules (12 to 128 characters) apply when a password is set, never at
// sign-in, so a sign-in answer gives nothing away.

export const signInBodySchema = z.object({
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(1024),
});

export const signInCodeBodySchema = z.object({
  mfaToken: z.string().min(1).max(200),
  /** Spaces are allowed, as authenticator apps show "123 456". */
  code: z
    .string()
    .max(20)
    .transform((value) => value.replace(/\s/g, "")),
});

export const mfaTokenResponseSchema = z.object({
  /** For the code step. Valid for 5 minutes. */
  mfaToken: z.string(),
});

export const signedInResponseSchema = z.object({
  user: z.object({ id: z.uuid(), name: z.string(), role: z.string() }),
});

export const profileResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  username: z.string(),
  role: z.string(),
  /** Sorted by code. requiresMfa: the action needs a 2FA code confirmed with POST /auth/mfa first. */
  permissions: z.array(z.object({ code: z.string(), requiresMfa: z.boolean() })),
  /** Until when this session's last confirmed 2FA code covers MFA actions; null if it does not. */
  mfaVerifiedUntil: z.iso.datetime().nullable(),
});

export const stepUpBodySchema = z.object({
  /** Spaces are allowed, as authenticator apps show "123 456". */
  code: z
    .string()
    .max(20)
    .transform((value) => value.replace(/\s/g, "")),
});

export const setupInfoResponseSchema = z.object({
  username: z.string(),
  name: z.string(),
  /** Which screen to show: set the password, or confirm the first 2FA code. */
  step: z.enum(["password", "code"]),
});

/** The rules (12 to 128 characters) are checked by the endpoint, with a clear message. */
export const setupPasswordBodySchema = z.object({
  password: z.string().min(1).max(1024),
});

export const setupPasswordResponseSchema = z.object({
  /** The new 2FA secret as an otpauth:// address, for a QR code. Shown only this once. */
  otpauthUri: z.string(),
});

export const setupCodeBodySchema = z.object({
  code: signInCodeBodySchema.shape.code,
});

export const errorResponseSchema = z.object({ message: z.string() });

/** A schema as OpenAPI 3.0 JSON, for the Swagger decorators. */
export function openApi(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }) as Record<string, unknown>;
}
