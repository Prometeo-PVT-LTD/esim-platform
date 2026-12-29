import { randomBytes } from "node:crypto";
import { type Algorithm, hash, verify } from "@node-rs/argon2";

/**
 * argon2id settings: the OWASP minimum (19 MiB of memory, 2 passes, 1 lane). Raise them
 * here; existing hashes keep working, because each hash stores its own settings.
 */
export const ARGON2_SETTINGS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

// Algorithm.Argon2id. The package declares it as a const enum, which this build cannot
// read at run time, so the value is written out.
const ARGON2ID: Algorithm = 2;
const OPTIONS = { algorithm: ARGON2ID, ...ARGON2_SETTINGS };

/** Length in characters as people count them (an emoji is one). */
function length(password: string): number {
  return [...password].length;
}

/** A message if the password breaks the length rules, otherwise null. */
export function passwordRuleProblem(password: string): string | null {
  const n = length(password);
  if (n < PASSWORD_MIN_LENGTH)
    return `The password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  if (n > PASSWORD_MAX_LENGTH)
    return `The password must be at most ${PASSWORD_MAX_LENGTH} characters`;
  return null;
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

let dummyHash: Promise<string> | undefined;

/**
 * A hash of a random password nobody knows, made once with the same settings. Checking
 * against it takes as long as a real check, so a missing or blocked account is not given
 * away by a faster answer.
 */
function dummy(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("base64url"));
  return dummyHash;
}

/**
 * True only if `storedHash` is a hash of `password`. With no hash (unknown, invited,
 * locked or disabled user) the password is checked against the dummy hash, which always
 * fails, so every refusal takes about the same time.
 */
export async function verifyPassword(
  storedHash: string | null,
  password: string,
): Promise<boolean> {
  if (storedHash === null) {
    await verify(await dummy(), password).catch(() => false);
    return false;
  }
  try {
    return await verify(storedHash, password);
  } catch {
    return false;
  }
}
