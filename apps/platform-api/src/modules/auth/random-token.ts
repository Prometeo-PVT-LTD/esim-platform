import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** A new random token: 32 bytes, base64url. Given out once; only its hash is kept. */
export function newRandomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The SHA-256 of a token, base64url. This is what is stored or kept in memory. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("base64url");
}

/** Compares two hashes in constant time. */
export function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
