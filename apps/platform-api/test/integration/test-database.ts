import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { loadLocalEnvFile } from "../../src/core/config/local-env.js";
import { readSecretFile } from "../../src/core/secrets/file-secret-store.js";

const run = promisify(execFile);
const appDir = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The admin database URL: DATABASE_URL in CI, otherwise the file named by
 * DATABASE_URL_FILE in the repo root .env (the same file the app reads).
 */
function adminUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  loadLocalEnvFile();
  const file = process.env.DATABASE_URL_FILE;
  if (!file) {
    throw new Error("Set DATABASE_URL (CI) or DATABASE_URL_FILE in the repo root .env.");
  }
  const secret = readSecretFile("DATABASE_URL_FILE", file);
  if ("problem" in secret) throw new Error(secret.problem);
  return secret.value;
}

export interface TestDatabase {
  url: string;
  drop(): Promise<void>;
}

/**
 * Creates an empty database with a random name next to the admin database,
 * applies every migration to it, and returns its URL. The real database is never touched.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const admin = new URL(adminUrl());
  const name = `esim_platform_test_${randomBytes(6).toString("hex")}`;

  const adminClient = new pg.Client({ connectionString: admin.toString() });
  await adminClient.connect();
  await adminClient.query(`CREATE DATABASE "${name}"`);
  await adminClient.end();

  const testUrl = new URL(admin.toString());
  testUrl.pathname = `/${name}`;

  await run("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: appDir,
    env: { ...process.env, DATABASE_URL: testUrl.toString() },
  });

  return {
    url: testUrl.toString(),
    async drop() {
      const client = new pg.Client({ connectionString: admin.toString() });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await client.end();
    },
  };
}
