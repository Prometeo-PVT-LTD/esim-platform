import { describe, expect, it } from "vitest";
import {
  base32,
  newTotpSecret,
  otpauthUri,
  totpCode,
  totpStep,
  verifyTotp,
} from "../src/modules/auth/totp.js";

// The SHA-1 secret from RFC 6238, appendix B.
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");
const at = (seconds: number) => new Date(seconds * 1000);

describe("totpCode", () => {
  it.each([
    [59, "287082"],
    [1_111_111_109, "081804"],
    [1_234_567_890, "005924"],
    [2_000_000_000, "279037"],
  ])("matches RFC 6238 at %i seconds", (seconds, code) => {
    expect(totpCode(RFC_SECRET, totpStep(at(seconds)))).toBe(code);
  });
});

describe("verifyTotp", () => {
  const now = at(1_234_567_890);
  const step = totpStep(now);
  const code = (offset: number) => totpCode(RFC_SECRET, step + BigInt(offset));

  it("accepts the current code and returns its step", () => {
    expect(verifyTotp(RFC_SECRET, code(0), now, null)).toBe(step);
  });

  it("accepts one step either side for clock drift, and no further", () => {
    expect(verifyTotp(RFC_SECRET, code(-1), now, null)).toBe(step - 1n);
    expect(verifyTotp(RFC_SECRET, code(1), now, null)).toBe(step + 1n);
    expect(verifyTotp(RFC_SECRET, code(-2), now, null)).toBeNull();
    expect(verifyTotp(RFC_SECRET, code(2), now, null)).toBeNull();
  });

  it("refuses a code used before (replay)", () => {
    const used = verifyTotp(RFC_SECRET, code(0), now, null);
    expect(used).toBe(step);
    expect(verifyTotp(RFC_SECRET, code(0), now, used)).toBeNull();
  });

  it("refuses an older code once a newer one was used", () => {
    expect(verifyTotp(RFC_SECRET, code(-1), now, step)).toBeNull();
    expect(verifyTotp(RFC_SECRET, code(1), now, step)).toBe(step + 1n);
  });

  it.each(["", "12345", "1234567", "12 345", "abcdef", " 005924"])(
    "refuses %j without checking",
    (value) => {
      expect(verifyTotp(RFC_SECRET, value, now, null)).toBeNull();
    },
  );

  it("refuses a code made with another secret", () => {
    expect(verifyTotp(newTotpSecret(), code(0), now, null)).toBeNull();
  });
});

describe("secrets and the otpauth address", () => {
  it("makes 20 random bytes", () => {
    const a = newTotpSecret();
    expect(a).toHaveLength(20);
    expect(a.equals(newTotpSecret())).toBe(false);
  });

  it("encodes base32 as RFC 4648 says, without padding", () => {
    expect(base32(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32(Buffer.from("f"))).toBe("MY");
  });

  it("builds an otpauth URI an authenticator app reads", () => {
    const uri = new URL(otpauthUri(RFC_SECRET, "made.up.owner"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/eSIM Platform:made.up.owner");
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: base32(RFC_SECRET),
      issuer: "eSIM Platform",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });
});
