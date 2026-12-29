import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 6 digits, a new code every 30 seconds, and the codes one step either side accepted. */
export const TOTP_SETTINGS = { digits: 6, stepSeconds: 30, driftSteps: 1 } as const;

/** Shown in the authenticator app next to the username. */
export const TOTP_ISSUER = "eSIM Platform";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A new random secret: 20 bytes, as RFC 4226 recommends. */
export function newTotpSecret(): Buffer {
  return randomBytes(20);
}

/** Base32 without padding, as authenticator apps expect. */
export function base32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** The otpauth:// address an authenticator app reads (usually as a QR code). */
export function otpauthUri(secret: Buffer, accountName: string): string {
  const label = encodeURIComponent(`${TOTP_ISSUER}:${accountName}`);
  const params = new URLSearchParams({
    secret: base32(secret),
    issuer: TOTP_ISSUER,
    algorithm: "SHA1",
    digits: String(TOTP_SETTINGS.digits),
    period: String(TOTP_SETTINGS.stepSeconds),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** The time-step a moment falls in. */
export function totpStep(now: Date): bigint {
  return BigInt(Math.floor(now.getTime() / 1000 / TOTP_SETTINGS.stepSeconds));
}

/** The code for one time-step (RFC 6238 with HMAC-SHA1). */
export function totpCode(secret: Buffer, step: bigint): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(step);
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = (digest[digest.length - 1] as number) & 0x0f;
  const number = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** TOTP_SETTINGS.digits).padStart(TOTP_SETTINGS.digits, "0");
}

/**
 * Checks a code against the current step and one step either side. Returns the step it
 * matched, or null. A step not greater than `lastUsedStep` is refused, so each code works
 * only once (and an older code never works after a newer one). Save the returned step as
 * platform_user.totp_last_used_step, in the same transaction as the sign-in.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  now: Date,
  lastUsedStep: bigint | null,
): bigint | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code);
  const current = totpStep(now);
  let matched: bigint | null = null;
  // Every candidate is compared, so the time taken does not show which one matched.
  for (let drift = -TOTP_SETTINGS.driftSteps; drift <= TOTP_SETTINGS.driftSteps; drift += 1) {
    const step = current + BigInt(drift);
    const same = timingSafeEqual(Buffer.from(totpCode(secret, step)), given);
    const fresh = lastUsedStep === null || step > lastUsedStep;
    if (same && fresh && matched === null) matched = step;
  }
  return matched;
}

/**
 * The encryption context of a user's TOTP secret (see Encryption): the stored value only
 * decrypts for that user's row.
 */
export function totpSecretContext(userId: string): string {
  return `platform_user.totp_secret:${userId}`;
}
