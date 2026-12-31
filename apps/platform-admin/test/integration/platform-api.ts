import { type ChildProcess, execFile, spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { apiDir } from "./database";

const run = promisify(execFile);

export const ADMIN_ORIGIN = "http://localhost:3100";
/** Compiled here, not in dist, so a running `pnpm dev` is never disturbed. Gitignored. */
const OUT_DIR = resolve(apiDir, "node_modules/.cache/platform-admin-integration");

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => done(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function ed25519Pem(): string {
  return generateKeyPairSync("ed25519")
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
}

export interface RunningApi {
  readonly url: string;
  /** Everything platform-api wrote to stdout and stderr. */
  output(): string;
  /** Runs the create-owner command with the same settings; returns what it printed. */
  createOwner(args: string[]): Promise<string>;
  stop(): Promise<void>;
}

/**
 * Compiles platform-api and starts it on a free port against `databaseUrl`, with throwaway
 * keys in a temporary folder. Only the settings given here are used: the repo's .env is not.
 */
export async function startPlatformApi(databaseUrl: string): Promise<RunningApi> {
  await run(
    "pnpm",
    ["exec", "tsc", "-p", "tsconfig.build.json", "--outDir", OUT_DIR, "--sourceMap", "false"],
    { cwd: apiDir },
  );

  const secrets = mkdtempSync(join(tmpdir(), "admin-int-"));
  const file = (name: string, content: string) => {
    const path = join(secrets, name);
    writeFileSync(path, content, { mode: 0o600 });
    return path;
  };
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    // Only stops platform-api reading a local .env file; APP_ENV below still says development.
    NODE_ENV: "production",
    APP_ENV: "development",
    PORT: String(port),
    ADMIN_ALLOWED_IPS: "",
    ADMIN_APP_ORIGIN: ADMIN_ORIGIN,
    TRUSTED_PROXIES: "",
    DATABASE_URL_FILE: file("database_url", databaseUrl),
    STAFF_JWT_SIGNING_KEY_FILE: file("staff.pem", ed25519Pem()),
    SUPPORT_TOKEN_SIGNING_KEY_FILE: file("support.pem", ed25519Pem()),
    ENCRYPTION_KEY_FILE: file("encryption_key", randomBytes(32).toString("base64")),
  };

  let output = "";
  const child: ChildProcess = spawn(process.execPath, [join(OUT_DIR, "main.api.js")], { env });
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));

  const url = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await exited;
    }
    rmSync(secrets, { recursive: true, force: true });
  };

  for (let tries = 0; ; tries += 1) {
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null || tries > 100) {
      await stop();
      throw new Error(`platform-api did not start:\n${output}`);
    }
    await new Promise((done) => setTimeout(done, 200));
  }

  return {
    url,
    output: () => output,
    async createOwner(args) {
      const { stdout } = await run(process.execPath, [join(OUT_DIR, "create-owner.js"), ...args], {
        env,
      });
      return stdout;
    },
    stop,
  };
}
