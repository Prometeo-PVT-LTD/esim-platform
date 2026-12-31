import { createHmac } from "node:crypto";

const STEP_SECONDS = 30;

function base32(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of text.replace(/=+$/, "").toUpperCase()) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error("Not a base32 key");
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

function codeAt(key: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = (digest[digest.length - 1] as number) & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/**
 * An authenticator app for a test: the key comes from the otpauth:// address the API gave.
 * The API takes each code once, and never one older than the last, and allows one step either
 * side of now; so each code is for the next unused step, waiting for it if it is too far ahead.
 */
export function authenticator(otpauthUri: string) {
  const secret = new URL(otpauthUri).searchParams.get("secret");
  if (!secret) throw new Error("The otpauth address has no key");
  const key = base32(secret);
  let lastStep = -Infinity;

  return async function nextCode(): Promise<string> {
    for (;;) {
      const seconds = Date.now() / 1000;
      const now = Math.floor(seconds / STEP_SECONDS);
      // The step before now stops working when this one ends: only use it with time to spare.
      const secondsLeft = STEP_SECONDS - (seconds % STEP_SECONDS);
      const step = Math.max(secondsLeft > 3 ? now - 1 : now, lastStep + 1);
      if (step <= now + 1) {
        lastStep = step;
        return codeAt(key, step);
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
  };
}
