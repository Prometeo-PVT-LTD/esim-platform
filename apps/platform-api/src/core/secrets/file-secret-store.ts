import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import {
  PLATFORM_SECRET_FILES,
  type PlatformSecretFileName,
  type PlatformSecretName,
  type SecretStore,
  SecretsError,
  UnsupportedSecretOperationError,
} from "./secret-store.js";

const LABEL = "[FileSecretStore]";

/** Bytes in the encryption key (AES-256). */
export const ENCRYPTION_KEY_BYTES = 32;

/** Canonical base64 with padding, as produced by "openssl rand -base64 32". */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function secretName(variable: PlatformSecretFileName): PlatformSecretName {
  return variable.slice(0, -"_FILE".length) as PlatformSecretName;
}

/** Reads one secret file. Returns the value, or a problem that never includes the content. */
export function readSecretFile(
  variable: string,
  path: string,
): { value: string } | { problem: string } {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      problem:
        code === "ENOENT"
          ? `${variable}: file not found (${path})`
          : `${variable}: file cannot be read (${path})`,
    };
  }
  const value = content.replace(/\r?\n$/, "");
  if (value.trim() === "") return { problem: `${variable}: file is empty (${path})` };
  return { value };
}

/** The Ed25519 private key in a PEM text, or null. Never reports why: the reason could quote the content. */
function ed25519PrivateKey(pem: string): KeyObject | null {
  try {
    const key = createPrivateKey({ key: pem, format: "pem" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

function isEncryptionKey(value: string): boolean {
  return BASE64.test(value) && Buffer.from(value, "base64").length === ENCRYPTION_KEY_BYTES;
}

/** Checks the content of the secrets that have a fixed format. Adds problems by name only. */
function checkFormats(values: ReadonlyMap<PlatformSecretName, string>, problems: string[]): void {
  const signingKey = (variable: PlatformSecretFileName): KeyObject | null => {
    const pem = values.get(secretName(variable));
    if (pem === undefined) return null; // already reported as missing or empty
    const key = ed25519PrivateKey(pem);
    if (!key) problems.push(`${variable}: must hold an Ed25519 private key in PEM format`);
    return key;
  };
  const staff = signingKey("STAFF_JWT_SIGNING_KEY_FILE");
  const support = signingKey("SUPPORT_TOKEN_SIGNING_KEY_FILE");
  if (staff && support) {
    // Compared by public key, so the same key written in two PEM forms is still caught.
    const publicKeyOf = (key: KeyObject) =>
      createPublicKey(key).export({ format: "der", type: "spki" });
    if (publicKeyOf(staff).equals(publicKeyOf(support))) {
      problems.push(
        "STAFF_JWT_SIGNING_KEY_FILE and SUPPORT_TOKEN_SIGNING_KEY_FILE: must hold two different keys",
      );
    }
  }

  const encryptionKey = values.get("ENCRYPTION_KEY");
  if (encryptionKey !== undefined && !isEncryptionKey(encryptionKey.trim())) {
    problems.push(
      `ENCRYPTION_KEY_FILE: must hold ${ENCRYPTION_KEY_BYTES} random bytes in base64 (for example from "openssl rand -base64 32")`,
    );
  }
}

/**
 * The platform's own secrets, stored as files (for example Podman secrets mounted under
 * /run/secrets). Each *_FILE variable holds the path of one file. Every file is read and
 * checked once, by load(), and the values are then kept in memory.
 *
 * Read-only: tenant secrets, which the platform writes, use another store (part 2).
 */
export class FileSecretStore implements SecretStore {
  readonly #values: ReadonlyMap<string, string>;

  private constructor(values: ReadonlyMap<string, string>) {
    this.#values = values;
  }

  /** Reads and checks every platform secret. Reports all problems at once. */
  static load(env: NodeJS.ProcessEnv): FileSecretStore {
    const values = new Map<PlatformSecretName, string>();
    const problems: string[] = [];

    for (const variable of PLATFORM_SECRET_FILES) {
      const path = env[variable]?.trim();
      if (!path) {
        problems.push(`${variable}: missing`);
        continue;
      }
      const result = readSecretFile(variable, path);
      if ("value" in result) values.set(secretName(variable), result.value);
      else problems.push(result.problem);
    }
    checkFormats(values, problems);

    if (problems.length > 0) throw new SecretsError(problems);
    return new FileSecretStore(values);
  }

  async get(name: string): Promise<string> {
    const value = this.#values.get(name);
    if (value === undefined) throw new SecretsError([`${name}: not configured`]);
    return value;
  }

  // Read-only: these take the interface's parameters and always reject.
  readonly put: SecretStore["put"] = async () => {
    throw new UnsupportedSecretOperationError("put");
  };

  readonly rotate: SecretStore["rotate"] = async () => {
    throw new UnsupportedSecretOperationError("rotate");
  };

  readonly delete: SecretStore["delete"] = async () => {
    throw new UnsupportedSecretOperationError("delete");
  };

  // Never show the values, however the store is printed or serialised.
  toString(): string {
    return LABEL;
  }

  toJSON(): string {
    return LABEL;
  }

  [inspect.custom](): string {
    return LABEL;
  }
}
