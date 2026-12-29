import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DecryptionError, Encryption } from "../src/core/crypto/encryption.js";

const KEY = randomBytes(32);
const MADE_UP = "made-up-totp-secret";

describe("Encryption (AES-256-GCM)", () => {
  it("round-trips a value", () => {
    const box = new Encryption(KEY);
    const stored = box.encrypt(MADE_UP, "user-1");
    expect(stored).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(stored).not.toContain(MADE_UP);
    expect(box.decrypt(stored, "user-1")).toBe(MADE_UP);
  });

  it("uses a new IV every time", () => {
    const box = new Encryption(KEY);
    expect(box.encrypt(MADE_UP, "user-1")).not.toBe(box.encrypt(MADE_UP, "user-1"));
  });

  it("reads the base64 ENCRYPTION_KEY", () => {
    const stored = new Encryption(KEY).encrypt(MADE_UP, "user-1");
    expect(Encryption.fromBase64(KEY.toString("base64")).decrypt(stored, "user-1")).toBe(MADE_UP);
  });

  it("refuses a wrong key, another context, and any change, without details", () => {
    const stored = new Encryption(KEY).encrypt(MADE_UP, "user-1");
    const parts = stored.split(".");
    const flip = (s: string) => (s.startsWith("A") ? `B${s.slice(1)}` : `A${s.slice(1)}`);
    const tampered = [
      [parts[0], parts[1], parts[2], flip(parts[3] as string)].join("."),
      [parts[0], parts[1], flip(parts[2] as string), parts[3]].join("."),
      [parts[0], flip(parts[1] as string), parts[2], parts[3]].join("."),
      `v2${stored.slice(2)}`,
      `${stored}.extra`,
      "garbage",
    ];
    const attempts: (() => string)[] = [
      () => new Encryption(randomBytes(32)).decrypt(stored, "user-1"),
      () => new Encryption(KEY).decrypt(stored, "user-2"),
      ...tampered.map((value) => () => new Encryption(KEY).decrypt(value, "user-1")),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow(DecryptionError);
      expect(attempt).toThrow("The value cannot be decrypted");
    }
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() => new Encryption(randomBytes(16))).toThrow("The encryption key must be 32 bytes");
  });

  it("never shows the key when printed", () => {
    const box = new Encryption(KEY);
    expect(String(box)).toBe("[Encryption]");
    expect(JSON.stringify({ box })).toBe('{"box":"[Encryption]"}');
  });
});
