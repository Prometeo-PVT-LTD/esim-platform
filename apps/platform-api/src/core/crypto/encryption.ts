import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Thrown when a stored value cannot be decrypted. Says nothing about the value or key. */
export class DecryptionError extends Error {
  override readonly name = "DecryptionError";

  constructor() {
    super("The value cannot be decrypted");
  }
}

/**
 * Encrypts small values (such as TOTP secrets) with AES-256-GCM and ENCRYPTION_KEY.
 * Each value gets a new random IV. `context` names what the value is for (for example the
 * user it belongs to); it is not stored, but decrypting with a different context fails,
 * so a value cannot be copied to another row.
 * Stored as v1.<iv>.<tag>.<ciphertext>, each part base64url.
 */
export class Encryption {
  readonly #key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error("The encryption key must be 32 bytes");
    this.#key = key;
  }

  /** From the base64 value of ENCRYPTION_KEY. */
  static fromBase64(value: string): Encryption {
    return new Encryption(Buffer.from(value, "base64"));
  }

  encrypt(plain: string, context: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(context, "utf8"));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [VERSION, iv, cipher.getAuthTag(), data]
      .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
      .join(".");
  }

  decrypt(stored: string, context: string): string {
    const [version, iv, tag, data, extra] = stored.split(".");
    if (version !== VERSION || !iv || !tag || data === undefined || extra !== undefined) {
      throw new DecryptionError();
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(iv, "base64url"), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        decipher.update(Buffer.from(data, "base64url")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      throw new DecryptionError();
    }
  }

  toString(): string {
    return "[Encryption]";
  }

  toJSON(): string {
    return "[Encryption]";
  }
}
