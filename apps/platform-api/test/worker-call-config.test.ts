import { inspect } from "node:util";
import { Test } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiModule } from "../src/api.module.js";
import { loadWorkerCallConfig } from "../src/core/config/worker-call-config.js";
import { loadSettings, loadWorkerSettings } from "../src/core/startup.js";
import { WorkerCallClient } from "../src/modules/worker-calls/worker-call-client.js";
import { WorkerCallServer } from "../src/modules/worker-calls/worker/worker-call-server.js";
import { WorkerModule } from "../src/worker.module.js";
import { TempSecretFolder, TEST_VALUES } from "./test-settings.js";

const HEX = "ab".repeat(32);
let folder: TempSecretFolder;
let valid: Record<string, string>;

beforeEach(() => {
  folder = new TempSecretFolder();
  valid = {
    WORKER_CALL_SOCKET: "/run/worker-calls/worker.sock",
    WORKER_CALL_KEY_FILE: folder.write("call_file", `${HEX}\n`),
  };
});
afterEach(() => folder.remove());

const problemsOf = (env: NodeJS.ProcessEnv): string => {
  try {
    loadWorkerCallConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

describe("the settings for calls to the worker", () => {
  it("loads both, and never shows the key when printed", () => {
    const config = loadWorkerCallConfig(valid)!;
    expect(config.socketPath).toBe("/run/worker-calls/worker.sock");
    expect(config.key()).toBe(HEX);
    expect(inspect(config, { depth: 5 }) + JSON.stringify(config)).not.toContain(HEX);
  });

  it("is null when neither is set", () => {
    expect(loadWorkerCallConfig({ WORKER_CALL_SOCKET: " " })).toBeNull();
  });

  it.each(["WORKER_CALL_SOCKET", "WORKER_CALL_KEY_FILE"])("refuses to be without %s", (name) => {
    expect(problemsOf({ ...valid, [name]: "" })).toContain(`${name}: missing`);
  });

  it("refuses a path that cannot be a socket", () => {
    expect(problemsOf({ ...valid, WORKER_CALL_SOCKET: "worker.sock" })).toContain("absolute");
    const long = `/${"x".repeat(103)}`;
    expect(problemsOf({ ...valid, WORKER_CALL_SOCKET: long })).toContain("at most 103 bytes");
  });

  it.each(["", "too-short", HEX.toUpperCase(), `${HEX}00`])("refuses the key %j", (text) => {
    const message = problemsOf({ ...valid, WORKER_CALL_KEY_FILE: folder.write("bad", text) });
    expect(message).toContain("WORKER_CALL_KEY_FILE:");
    if (text) expect(message).not.toContain(text);
  });

  it("is reported by the API and the worker together with other problems", () => {
    const env = { ...TEST_VALUES, ...folder.writeAll(), ...valid, WORKER_CALL_SOCKET: "" };
    for (const load of [loadSettings, loadWorkerSettings]) {
      expect(() => load(env)).toThrow("WORKER_CALL_SOCKET: missing");
      expect(() => load({ ...env, ADMIN_APP_ORIGIN: "" })).toThrow(
        /ADMIN_APP_ORIGIN[^]*WORKER_CALL_SOCKET/,
      );
    }
  });
});

it("gives the API only the client, and the worker only the server", async () => {
  const settings = loadWorkerSettings({ ...TEST_VALUES, ...folder.writeAll() });
  const build = (module: Parameters<typeof Test.createTestingModule>[0]["imports"]) =>
    Test.createTestingModule({ imports: module }).compile();
  const [api, worker] = [
    await build([ApiModule.forRoot(settings)]),
    await build([WorkerModule.forRoot(settings)]),
  ];
  try {
    const find = { strict: false };
    expect(api.get(WorkerCallClient, find)).toBeInstanceOf(WorkerCallClient);
    expect(() => api.get(WorkerCallServer, find)).toThrow();
    expect(worker.get(WorkerCallServer, find)).toBeInstanceOf(WorkerCallServer);
    expect(() => worker.get(WorkerCallClient, find)).toThrow();
  } finally {
    await api.close();
    await worker.close();
  }
});
