import { createPrivateKey, sign as cryptoSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AccessTokens } from "../src/modules/auth/access-token.js";
import { newEd25519Pem } from "./test-settings.js";

const STAFF_KEY = newEd25519Pem();
const SUPPORT_KEY = newEd25519Pem();
const CLAIMS = {
  sub: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  sid: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
};
const NOW = new Date("2027-01-04T09:00:00Z");
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Builds a token by hand, signed with `key`, to try things the signer never makes. */
function handMade(header: object, payload: object, key = STAFF_KEY): string {
  const data = `${b64(header)}.${b64(payload)}`;
  const signature = cryptoSign(null, Buffer.from(data), createPrivateKey(key)).toString(
    "base64url",
  );
  return `${data}.${signature}`;
}

const validPayload = () => {
  const iat = Math.floor(NOW.getTime() / 1000);
  return { iss: "platform", aud: "platform-api", typ: "staff", ...CLAIMS, iat, exp: iat + 900 };
};

describe("AccessTokens", () => {
  const tokens = new AccessTokens(STAFF_KEY);

  it("signs a token that verifies, holding only who and which session", () => {
    const token = tokens.sign(CLAIMS, NOW);
    expect(tokens.verify(token, NOW)).toEqual(CLAIMS);
    const [header, payload] = token.split(".");
    expect(JSON.parse(Buffer.from(header as string, "base64url").toString())).toEqual({
      alg: "EdDSA",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(payload as string, "base64url").toString())).toEqual(
      validPayload(),
    );
  });

  it("is valid for 15 minutes", () => {
    const token = tokens.sign(CLAIMS, NOW);
    expect(tokens.verify(token, new Date(NOW.getTime() + 899_000))).toEqual(CLAIMS);
    expect(tokens.verify(token, new Date(NOW.getTime() + 900_000))).toBeNull();
  });

  it("refuses a token signed with another key, including the support token key", () => {
    expect(tokens.verify(new AccessTokens(SUPPORT_KEY).sign(CLAIMS, NOW), NOW)).toBeNull();
    expect(tokens.verify(new AccessTokens(newEd25519Pem()).sign(CLAIMS, NOW), NOW)).toBeNull();
  });

  it.each([
    ["typ", { typ: "support" }],
    ["aud", { aud: "tenant-api" }],
    ["iss", { iss: "tenant" }],
    ["sub", { sub: "not-a-uuid" }],
    ["sid", { sid: undefined }],
    ["exp", { exp: undefined }],
  ])("refuses a wrong %s, even when signed with the right key", (_field, change) => {
    expect(
      tokens.verify(handMade({ alg: "EdDSA", typ: "JWT" }, { ...validPayload(), ...change }), NOW),
    ).toBeNull();
  });

  it("refuses any other algorithm in the header", () => {
    for (const header of [
      { alg: "none", typ: "JWT" },
      { alg: "HS256", typ: "JWT" },
      { alg: "EdDSA" },
    ]) {
      expect(tokens.verify(handMade(header, validPayload()), NOW)).toBeNull();
    }
    const [header, payload] = tokens.sign(CLAIMS, NOW).split(".");
    expect(tokens.verify(`${header}.${payload}.`, NOW)).toBeNull();
  });

  it("refuses a changed payload and malformed tokens", () => {
    const [header, , signature] = tokens.sign(CLAIMS, NOW).split(".");
    const changed = b64({ ...validPayload(), sub: CLAIMS.sid });
    expect(tokens.verify(`${header}.${changed}.${signature}`, NOW)).toBeNull();
    for (const bad of ["", "a.b", "a.b.c.d", "made-up-token"]) {
      expect(tokens.verify(bad, NOW)).toBeNull();
    }
  });

  it("refuses a key that is not Ed25519 and never prints the key", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(
      () => new AccessTokens(privateKey.export({ format: "pem", type: "pkcs8" }) as string),
    ).toThrow("STAFF_JWT_SIGNING_KEY must be an Ed25519 key");
    expect(String(tokens)).toBe("[AccessTokens]");
    expect(JSON.stringify({ tokens })).toBe('{"tokens":"[AccessTokens]"}');
  });
});
