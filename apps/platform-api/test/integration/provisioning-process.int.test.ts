import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { type ProvisioningSetup, setUpProvisioning, waitFor } from "./provisioning-setup.js";

const appDir = fileURLToPath(new URL("../..", import.meta.url));
// Inside node_modules, so the built file finds the packages it imports.
const outDir = join(appDir, "node_modules", ".test-worker", String(process.pid));

let setup: ProvisioningSetup;
let folder: TempSecretFolder;
const children: ChildProcess[] = [];

beforeAll(async () => {
  setup = await setUpProvisioning({ create: ["quick", "slow", "last"] });
  await setup.prisma.$executeRaw`CREATE TABLE test_step (
    n serial, job_id text, step text, event text)`;
  folder = new TempSecretFolder();
  await build({
    root: appDir,
    configFile: false,
    logLevel: "error",
    build: {
      ssr: true,
      outDir,
      target: "node22",
      rollupOptions: {
        input: { worker: "test/fixtures/worker-process.ts", main: "src/main.worker.ts" },
        output: { entryFileNames: "[name].mjs" },
      },
    },
  });
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});
afterAll(async () => {
  rmSync(outDir, { recursive: true, force: true });
  folder?.remove();
  await setup?.tearDown();
});

function spawnWorker(file: "worker.mjs" | "main.mjs", env: Record<string, string>) {
  const child = spawn(process.execPath, [join(outDir, file)], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production", // never read the repo's .env
      ...TEST_VALUES,
      ...folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: setup.db.url }),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let output = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (d) => (output += d));
  return { child, output: () => output };
}

async function startWorker(slowMs: number): Promise<ChildProcess> {
  const { child, output } = spawnWorker("worker.mjs", { SLOW_MS: String(slowMs) });
  await waitFor("the worker to start", async () => {
    if (child.exitCode !== null) throw new Error(`The worker stopped: ${output()}`);
    return output().includes("ready");
  });
  return child;
}

async function notes(jobId: string): Promise<string[]> {
  const rows = await setup.prisma.$queryRaw<{ note: string }[]>`
    SELECT step || ' ' || event AS note FROM test_step WHERE job_id = ${jobId} ORDER BY n`;
  return rows.map((row) => row.note);
}
const reached = (jobId: string, note: string) =>
  waitFor(note, async () => (await notes(jobId)).includes(note));

describe("a real worker process", () => {
  it("killed in the middle of a step, another one runs that step again and finishes", async () => {
    const worker = await startWorker(60_000);
    const jobId = await setup.newJob();
    await reached(jobId, "slow start");
    worker.kill("SIGKILL");
    await once(worker, "exit");
    const stopped = await setup.service.get(jobId);
    expect(stopped.status).toBe("running");
    expect(stopped.steps.map((s) => s.status)).toEqual(["done", "running", "pending"]);

    await startWorker(0);
    await waitFor("the job", async () => (await setup.service.get(jobId)).status === "succeeded");
    expect(await notes(jobId)).toEqual([
      "quick start",
      "quick end",
      "slow start",
      "slow start",
      "slow end",
      "last start",
      "last end",
    ]);
    expect((await setup.service.get(jobId)).steps.map((s) => s.attempts)).toEqual([1, 2, 1]);
  });

  it("asked to stop during a step, finishes and saves it first, and starts no other", async () => {
    const worker = await startWorker(4000);
    const jobId = await setup.newJob();
    await reached(jobId, "slow start");
    worker.kill("SIGTERM");
    await once(worker, "exit");
    expect(await notes(jobId)).toEqual(["quick start", "quick end", "slow start", "slow end"]);
    const job = await setup.service.get(jobId);
    expect(job.status).toBe("running");
    expect(job.steps.map((s) => `${s.status} ${s.attempts}`)).toEqual([
      "done 1",
      "done 1",
      "pending 0",
    ]);

    await startWorker(0);
    await waitFor("the job", async () => (await setup.service.get(jobId)).status === "succeeded");
    expect(await notes(jobId)).toHaveLength(6);
  });
});

// No deploy settings here, so not even "false" can delete anything on this machine.
describe("SECRET_CLEANUP_PAUSED in the real worker", () => {
  /** The output of the worker until it has started and said what is turned off. */
  async function outputWith(env: Record<string, string>): Promise<string> {
    const { output } = spawnWorker("main.mjs", env);
    await waitFor("the worker to start", async () => output().includes("deploys are not set up"));
    return output();
  }
  const HOW_TO_TURN_ON = "To turn it on, set SECRET_CLEANUP_PAUSED=false";

  it.each([
    ["missing", {}],
    ["empty", { SECRET_CLEANUP_PAUSED: "" }],
    ["true", { SECRET_CLEANUP_PAUSED: "true" }],
  ])("warns at startup that the clean-up is paused when it is %s", async (_, env) => {
    expect(await outputWith(env as Record<string, string>)).toContain(HOW_TO_TURN_ON);
  });

  it("does not warn when it is false", async () => {
    expect(await outputWith({ SECRET_CLEANUP_PAUSED: "false" })).not.toContain(HOW_TO_TURN_ON);
  });

  it("stops the worker on a typo", async () => {
    const { child, output } = spawnWorker("main.mjs", { SECRET_CLEANUP_PAUSED: "fasle" });
    await once(child, "close");
    expect(child.exitCode).toBe(1);
    expect(output()).toContain("SECRET_CLEANUP_PAUSED: must be true or false");
    expect(output()).not.toContain("Worker started");
  });
});
