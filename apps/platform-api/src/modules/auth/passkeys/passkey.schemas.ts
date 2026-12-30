import { z } from "zod";

// Request and response shapes of /auth/passkeys. The browser's answers are passed to the
// WebAuthn library as they are; these limits only stop absurd input.

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const b64 = (max: number) => z.string().min(1).max(max).regex(BASE64URL, "must be base64url");

export const PASSKEY_NAME_MAX = 100;

export const passkeyNameSchema = z
  .string()
  .trim()
  .min(1, "must not be empty")
  .max(PASSKEY_NAME_MAX, `must be at most ${PASSKEY_NAME_MAX} characters`);

/** What navigator.credentials.create() returned, in its JSON form. */
export const registrationResponseSchema = z.looseObject({
  id: b64(1024),
  rawId: b64(1024),
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: b64(8192),
    attestationObject: b64(65536),
    transports: z.array(z.string().max(50)).max(10).optional(),
  }),
  clientExtensionResults: z.looseObject({}).default({}),
  authenticatorAttachment: z.string().max(50).optional(),
});

/** POST /auth/passkeys. */
export const addPasskeyBodySchema = z.object({
  response: registrationResponseSchema,
  /** e.g. "MacBook Touch ID" */
  name: passkeyNameSchema,
});

export type AddPasskeyBody = z.infer<typeof addPasskeyBodySchema>;

export const passkeyViewSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  /** Set when a sign-in counter didn't move forward: the passkey may have been copied. */
  flaggedAt: z.iso.datetime().nullable(),
});

export const passkeyListResponseSchema = z.object({ passkeys: z.array(passkeyViewSchema) });

/** What navigator.credentials.get() returned, in its JSON form. */
export const authenticationResponseSchema = z.looseObject({
  id: b64(1024),
  rawId: b64(1024),
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: b64(8192),
    authenticatorData: b64(8192),
    signature: b64(1024),
    userHandle: b64(1024).optional(),
  }),
  clientExtensionResults: z.looseObject({}).default({}),
  authenticatorAttachment: z.string().max(50).optional(),
});

const mfaTokenSchema = z.string().min(1).max(200);

/** POST /auth/sign-in/passkey/options. */
export const signInPasskeyOptionsBodySchema = z.object({ mfaToken: mfaTokenSchema });

/** POST /auth/sign-in/passkey. */
export const signInPasskeyBodySchema = z.object({
  mfaToken: mfaTokenSchema,
  response: authenticationResponseSchema,
});

export type SignInPasskeyBody = z.infer<typeof signInPasskeyBodySchema>;

/** POST /auth/mfa/passkey. */
export const stepUpPasskeyBodySchema = z.object({ response: authenticationResponseSchema });

export type StepUpPasskeyBody = z.infer<typeof stepUpPasskeyBodySchema>;
