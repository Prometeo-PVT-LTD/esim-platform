import { createPrivateKey, createPublicKey, type KeyObject, sign, verify } from "node:crypto";

/** How long an access token is valid. */
export const ACCESS_TOKEN_MINUTES = 15;

const HEADER = { alg: "EdDSA", typ: "JWT" } as const;
const ENCODED_HEADER = Buffer.from(JSON.stringify(HEADER)).toString("base64url");
const ISSUER = "platform";
const AUDIENCE = "platform-api";
const TYPE = "staff";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Who an access token speaks for. It never holds permissions. */
export interface AccessClaims {
  /** The staff member's id. */
  readonly sub: string;
  /** The session's id. */
  readonly sid: string;
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * Staff access tokens: JWTs signed with Ed25519 and STAFF_JWT_SIGNING_KEY, valid for 15
 * minutes, with sub, sid, typ "staff", iss "platform", aud "platform-api", iat and exp.
 * Only this exact header is accepted, so no other algorithm can be slipped in.
 */
export class AccessTokens {
  readonly #privateKey: KeyObject;
  readonly #publicKey: KeyObject;

  constructor(privateKeyPem: string) {
    this.#privateKey = createPrivateKey(privateKeyPem);
    if (this.#privateKey.asymmetricKeyType !== "ed25519") {
      throw new Error("STAFF_JWT_SIGNING_KEY must be an Ed25519 key");
    }
    this.#publicKey = createPublicKey(this.#privateKey);
  }

  sign(claims: AccessClaims, now: Date): string {
    const iat = Math.floor(now.getTime() / 1000);
    const payload = encode({
      iss: ISSUER,
      aud: AUDIENCE,
      typ: TYPE,
      sub: claims.sub,
      sid: claims.sid,
      iat,
      exp: iat + ACCESS_TOKEN_MINUTES * 60,
    });
    const data = `${ENCODED_HEADER}.${payload}`;
    const signature = sign(null, Buffer.from(data), this.#privateKey).toString("base64url");
    return `${data}.${signature}`;
  }

  /** The claims of a valid, unexpired staff token, or null for anything else. */
  verify(token: string, now: Date): AccessClaims | null {
    const [header, payload, signature, extra] = token.split(".");
    if (header !== ENCODED_HEADER || !payload || !signature || extra !== undefined) return null;
    const signed = verify(
      null,
      Buffer.from(`${header}.${payload}`),
      this.#publicKey,
      Buffer.from(signature, "base64url"),
    );
    if (!signed) return null;

    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      return null;
    }
    const seconds = now.getTime() / 1000;
    const valid =
      claims.iss === ISSUER &&
      claims.aud === AUDIENCE &&
      claims.typ === TYPE &&
      typeof claims.sub === "string" &&
      UUID.test(claims.sub) &&
      typeof claims.sid === "string" &&
      UUID.test(claims.sid) &&
      typeof claims.exp === "number" &&
      claims.exp > seconds;
    return valid ? { sub: claims.sub as string, sid: claims.sid as string } : null;
  }

  toString(): string {
    return "[AccessTokens]";
  }

  toJSON(): string {
    return "[AccessTokens]";
  }
}
