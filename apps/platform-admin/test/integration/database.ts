import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import pg from "pg";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
export const apiDir = resolve(repoRoot, "apps/platform-api");

/**
 * The admin database URL: DATABASE_URL in CI, otherwise the file named by DATABASE_URL_FILE
 * in the repo root .env (the same file platform-api reads in development).
 */
function adminUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envFile = resolve(repoRoot, ".env");
  const file = existsSync(envFile)
    ? parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL_FILE
    : undefined;
  if (!file) throw new Error("Set DATABASE_URL (CI) or DATABASE_URL_FILE in the repo root .env.");
  const path = isAbsolute(file) ? file : resolve(dirname(envFile), file);
  return readFileSync(path, "utf8").trim();
}

export interface TestDatabase {
  readonly url: string;
  drop(): Promise<void>;
}

/**
 * An empty database with a random name next to the admin database, with every platform-api
 * migration applied. The real database is never touched.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const admin = adminUrl();
  const name = `esim_admin_test_${randomBytes(6).toString("hex")}`;
  const query = async (sql: string) => {
    const client = new pg.Client({ connectionString: admin });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };

  await query(`CREATE DATABASE "${name}"`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  await run("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_URL: url.toString() },
  });

  return {
    url: url.toString(),
    drop: () => query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  };
}
