// Checks what the real tenant app needs, and prints names, file modes and
// a short fingerprint of each secret (to see which value a container has), never values.
// SFTP_USER chooses how a service misbehaves, because the platform passes it on unchanged.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";

const VALUES = ["TENANT_ID", "APP_URL", "SFTP_HOST", "SFTP_USER"];
const FILES = [
  "DATABASE_URL_FILE",
  "YESIM_TOKEN_FILE",
  "JWT_SIGNING_KEY_FILE",
  "PLATFORM_PUBLIC_KEY_FILE",
  "SERVICE_KEY_HASH_FILE",
  process.env.SFTP_KEY_FILE ? "SFTP_KEY_FILE" : "SFTP_PASSWORD_FILE",
];

/** The mounted secrets. Podman itself can add an empty folder here, which does not count. */
export const secretFiles = () =>
  readdirSync("/run/secrets", { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .join(" ");

export function check() {
  for (const name of VALUES) if (!process.env[name]) throw new Error(`${name}: missing`);
  for (const name of FILES) {
    const value = readFileSync(process.env[name], "utf8");
    if (value === "") throw new Error(`${name}: empty`);
    const print = createHash("sha256").update(value).digest("hex").slice(0, 12);
    const { mode, uid } = statSync(process.env[name]);
    console.log(`${name} mode=${(mode & 0o777).toString(8)} uid=${uid} print=${print}`);
  }
  console.log(`files: ${secretFiles()}`);
  process.on("SIGTERM", () => process.exit(0));
  return process.env.SFTP_USER;
}
