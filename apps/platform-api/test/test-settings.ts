import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import type { PlatformSecretFileName } from "../src/core/secrets/secret-store.js";
import { loadSettings, type Settings } from "../src/core/startup.js";

/** Plain settings for tests: development, so no IP list is needed. */
export const TEST_VALUES = {
  APP_ENV: "development",
  ADMIN_APP_ORIGIN: "http://localhost:3100",
} as const;

/** A new Ed25519 private key in PEM format, made for the test and never stored. */
export function newEd25519Pem(): string {
  return generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
}

/** A new private key in OpenSSH format, as staff would give for SFTP. Never stored. */
export function newSshKey(): string {
  return ssh2.utils.generateKeyPairSync("ed25519").private;
}

/** Made-up secret values. The keys are generated for each test run. */
export function testSecretValues(): Record<PlatformSecretFileName, string> {
  return {
    DATABASE_URL_FILE: "postgresql://made-up-user:made-up-password@127.0.0.1:5433/made_up",
    STAFF_JWT_SIGNING_KEY_FILE: newEd25519Pem(),
    SUPPORT_TOKEN_SIGNING_KEY_FILE: newEd25519Pem(),
    ENCRYPTION_KEY_FILE: randomBytes(32).toString("base64"),
  };
}

/** A temporary folder of secret files, deleted with remove(). */
export class TempSecretFolder {
  readonly dir = mkdtempSync(join(tmpdir(), "platform-secrets-"));

  /** Writes one file and returns its path. */
  write(fileName: string, content: string): string {
    const path = join(this.dir, fileName);
    writeFileSync(path, content);
    return path;
  }

  /** Writes every platform secret (with a trailing newline) and returns the *_FILE variables. */
  writeAll(
    values: Record<PlatformSecretFileName, string> = testSecretValues(),
  ): Record<PlatformSecretFileName, string> {
    const env = {} as Record<PlatformSecretFileName, string>;
    for (const [variable, value] of Object.entries(values) as [PlatformSecretFileName, string][]) {
      env[variable] = this.write(variable.toLowerCase(), `${value}\n`);
    }
    return env;
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Valid settings for tests, with the secrets in the given folder. */
export function loadTestSettings(folder: TempSecretFolder): Settings {
  return loadSettings({ ...TEST_VALUES, ...folder.writeAll() });
}
