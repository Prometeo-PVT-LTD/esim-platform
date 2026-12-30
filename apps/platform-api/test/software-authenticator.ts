import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

// A tiny passkey device for tests: made-up P-256 keys, no attestation ("none"). It builds
// the same JSON a browser returns from navigator.credentials.create() and .get(), and lets
// a test choose what a real device decides (user verified or not, the counter, origin).

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_DATA = 0x40;

const b64url = (data: Uint8Array | string) => Buffer.from(data).toString("base64url");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest();

function uint32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

export interface CeremonyOptions {
  /** Whether the device checked a PIN or biometrics. Default true. */
  readonly userVerified?: boolean;
  /** The origin the browser reports. Default: the origin given to the constructor. */
  readonly origin?: string;
  /** The RP ID the device signs for. Default: the host of the origin. */
  readonly rpId?: string;
}

export class SoftwareAuthenticator {
  readonly credentialId: string;
  readonly #privateKey: KeyObject;
  readonly #publicKey: KeyObject;
  /** The device's sign-in counter; each sign-in adds 1 unless the test sets it. */
  counter: number;

  constructor(
    private readonly origin: string,
    options: { counter?: number } = {},
  ) {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = pair.privateKey;
    this.#publicKey = pair.publicKey;
    this.credentialId = b64url(randomBytes(32));
    this.counter = options.counter ?? 0;
  }

  /** The answer to navigator.credentials.create() for these options. */
  register(options: { challenge: string }, ceremony: CeremonyOptions = {}) {
    const origin = ceremony.origin ?? this.origin;
    const clientDataJSON = JSON.stringify({
      type: "webauthn.create",
      challenge: options.challenge,
      origin,
      crossOrigin: false,
    });
    const jwk = this.#publicKey.export({ format: "jwk" });
    const coseKey = new Map<number, number | Uint8Array>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x as string, "base64url")],
      [-3, Buffer.from(jwk.y as string, "base64url")],
    ]);
    const credentialId = Buffer.from(this.credentialId, "base64url");
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(credentialId.length);
    const authData = Buffer.concat([
      sha256(ceremony.rpId ?? new URL(origin).hostname),
      Buffer.from([this.#flags(ceremony) | FLAG_ATTESTED_DATA]),
      uint32(this.counter),
      Buffer.alloc(16), // AAGUID: none
      idLength,
      credentialId,
      Buffer.from(isoCBOR.encode(coseKey)),
    ]);
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Map<string, never> | Uint8Array>([
        ["fmt", "none"],
        ["attStmt", new Map<string, never>()],
        ["authData", authData],
      ]),
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  /** The answer to navigator.credentials.get() for these options. Adds 1 to the counter first. */
  authenticate(
    options: { challenge: string },
    ceremony: CeremonyOptions & { counter?: number } = {},
  ) {
    this.counter = ceremony.counter ?? this.counter + 1;
    const origin = ceremony.origin ?? this.origin;
    const clientDataJSON = JSON.stringify({
      type: "webauthn.get",
      challenge: options.challenge,
      origin,
      crossOrigin: false,
    });
    const authData = Buffer.concat([
      sha256(ceremony.rpId ?? new URL(origin).hostname),
      Buffer.from([this.#flags(ceremony)]),
      uint32(this.counter),
    ]);
    const signature = sign(
      "sha256",
      Buffer.concat([authData, sha256(clientDataJSON)]),
      this.#privateKey,
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  #flags(ceremony: CeremonyOptions): number {
    return FLAG_USER_PRESENT | (ceremony.userVerified === false ? 0 : FLAG_USER_VERIFIED);
  }
}
