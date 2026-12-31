import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeployNotConfiguredError } from "../src/core/config/deploy-config.js";
import { PodmanError } from "../src/modules/deploy/podman/podman-errors.js";
import { FORM_PURPOSES } from "../src/modules/secrets/secret-names.js";
import type { FormSecretRequest } from "../src/modules/worker-calls/worker-call.js";
import {
  WorkerCallClient,
  WorkerCallError,
} from "../src/modules/worker-calls/worker-call-client.js";
import {
  FormSecretConflictError,
  type FormSecretWriter,
} from "../src/modules/worker-calls/worker/form-secret-writer.js";
import {
  WorkerCallServer,
  WorkerSocketError,
} from "../src/modules/worker-calls/worker/worker-call-server.js";

/** Made up. No part of it is a word that an answer or a log could hold by chance. */
const MARKER = "purple-walrus-picnic";
const RIGHT = randomBytes(32).toString("hex");
const DONE = { name: "strata-demo-yesim-token", result: "created", removed: null } as const;

let dir: string;
let path: string;
let store: ReturnType<typeof vi.fn<FormSecretWriter["store"]>>;
let logged: string[];
const servers: WorkerCallServer[] = [];
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync("/tmp/worker-calls-"); // short: a socket's path may not be long
  path = join(dir, "worker.sock");
  store = vi.fn<FormSecretWriter["store"]>().mockResolvedValue(DONE);
  logged = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation((...parts: unknown[]) => {
      logged.push(`${method}: ${parts.map(String).join(" ")}`);
    });
  }
});
afterEach(async () => {
  for (const server of servers.splice(0)) await server.onModuleDestroy();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const configWith = (key = RIGHT) => ({ socketPath: path, key: () => key });

async function startServer(stopWaitMs?: number): Promise<WorkerCallServer> {
  const server = new WorkerCallServer(configWith(), { store }, stopWaitMs);
  await server.onModuleInit();
  servers.push(server);
  return server;
}

const formSecret = (change: Partial<FormSecretRequest> = {}): FormSecretRequest => ({
  tenantId: randomUUID(),
  slug: "demo",
  purpose: "yesim-token",
  value: MARKER,
  ...change,
});

/** The error of a call that must fail. */
async function failure(call: Promise<unknown>): Promise<WorkerCallError> {
  const error = await call.then(
    () => expect.unreachable(),
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(WorkerCallError);
  expect(inspect(error, { depth: 5 })).not.toContain(MARKER);
  return error as WorkerCallError;
}

/** Sends text as it is, and returns everything the worker answers. */
function sendRaw(text: string): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect(path, () => socket.write(text));
    socket.setEncoding("utf8").on("data", (part: string) => (answer += part));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(answer));
  });
}
const post = (body: string, { key = RIGHT, address = "/form-secret", length = "" } = {}) =>
  sendRaw(
    `POST ${address} HTTP/1.1\r\nHost: worker\r\nX-Worker-Call-Key: ${key}\r\n` +
      `Content-Length: ${length || Buffer.byteLength(body)}\r\n\r\n${body}`,
  );

describe("a call to the worker", () => {
  it("hands over the secret and returns only its name", async () => {
    await startServer();
    const request = formSecret();
    const requestId = randomUUID();
    expect(await new WorkerCallClient(configWith()).storeFormSecret(request, requestId)).toEqual(
      DONE,
    );
    const [tenant, purpose, value, call] = store.mock.calls[0]!;
    expect([tenant.id, tenant.slug, purpose, value]).toEqual([
      request.tenantId,
      "demo",
      "yesim-token",
      MARKER,
    ]);
    expect(call.requestId).toBe(requestId);
    expect(logged.join()).toContain(DONE.name);
    expect(logged.join()).not.toContain(MARKER);
  });

  it("refuses a wrong key", async () => {
    await startServer();
    const client = new WorkerCallClient(configWith(randomBytes(32).toString("hex")));
    expect(await failure(client.storeFormSecret(formSecret(), "r"))).toMatchObject({
      code: "worker_refused",
      status: 401,
    });
    expect(store).not.toHaveBeenCalled();
  });

  it("checks the key before the body: it answers while the body has not come", async () => {
    await startServer();
    const answer = await post(MARKER, { key: "wrong", length: "5000" });
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    // Also before it looks at the address or the size.
    expect(await post("", { key: "", address: `/${MARKER}` })).toMatch(/^HTTP\/1\.1 401 /);
    expect(await post("", { key: "wrong", length: "99999999" })).toMatch(/^HTTP\/1\.1 401 /);
    expect(answer + logged.join()).not.toContain(MARKER);
  });

  it("has nothing at any other address or method", async () => {
    await startServer();
    expect(await post("{}", { address: `/${MARKER}` })).toMatch(/^HTTP\/1\.1 404 /);
    const get = `GET /form-secret HTTP/1.1\r\nHost: w\r\nX-Worker-Call-Key: ${RIGHT}\r\n\r\n`;
    expect(await sendRaw(get)).toMatch(/^HTTP\/1\.1 404 /);
  });

  it("refuses a request that is too large, announced or not", async () => {
    await startServer();
    const big = JSON.stringify(formSecret({ value: MARKER.repeat(2000) }));
    const answers = [
      await post("", { length: String(32 * 1024 + 1) }),
      await sendRaw(
        `POST /form-secret HTTP/1.1\r\nHost: w\r\nX-Worker-Call-Key: ${RIGHT}\r\n` +
          `Transfer-Encoding: chunked\r\n\r\n${big.length.toString(16)}\r\n${big}\r\n`,
      ),
    ];
    for (const answer of answers) {
      expect(answer).toMatch(/^HTTP\/1\.1 413 /);
      expect(answer).not.toContain(MARKER);
    }
    expect(store).not.toHaveBeenCalled();
  });

  it("takes an SSH key of 16 kilobytes", async () => {
    await startServer();
    const value = "line of text\n".repeat(1260);
    await new WorkerCallClient(configWith()).storeFormSecret(
      formSecret({ purpose: "sftp-key", value }),
      "r",
    );
    expect(store.mock.calls[0]![2]).toBe(value);
  });

  it("takes only the three purposes", async () => {
    await startServer();
    for (const purpose of FORM_PURPOSES) {
      expect(await post(JSON.stringify(formSecret({ purpose })))).toMatch(/^HTTP\/1\.1 200 /);
    }
    expect(store).toHaveBeenCalledTimes(3);
    for (const purpose of ["db-url", "service-key", "jwt-signing-key", MARKER, "", null, 1]) {
      const answer = await post(JSON.stringify({ ...formSecret(), purpose }));
      expect(answer).toMatch(/^HTTP\/1\.1 400 /);
      expect(answer).not.toContain(MARKER);
    }
    expect(store).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["broken JSON", `{"value":"${MARKER}`],
    ["text that is not JSON", MARKER],
    ["no body", ""],
    ["a list", JSON.stringify([MARKER])],
    ["an unknown field", JSON.stringify({ ...formSecret(), [MARKER]: 1 })],
    ["a wrong tenant id", JSON.stringify(formSecret({ tenantId: MARKER }))],
    ["a wrong slug", JSON.stringify(formSecret({ slug: MARKER }))],
    ["an empty value", JSON.stringify(formSecret({ value: " \n", slug: MARKER }))],
    ["a value that is not text", JSON.stringify({ ...formSecret(), value: { [MARKER]: 1 } })],
  ])("never repeats anything from %s", async (_what, body) => {
    await startServer();
    const answer = await post(body);
    expect(answer).toMatch(/^HTTP\/1\.1 400 /);
    expect(JSON.parse(answer.split("\r\n\r\n")[1]!)).toEqual({
      error: { code: "invalid_input", message: expect.any(String) as string },
    });
    expect(answer + logged.join()).not.toContain(MARKER);
    expect(store).not.toHaveBeenCalled();
  });

  it.each([
    ["a conflict", new FormSecretConflictError(), 409, "worker_conflict"],
    ["Podman's error", new PodmanError("create", "secret x", "HTTP 500"), 503, "worker_refused"],
    ["no deploy settings", new DeployNotConfiguredError(), 503, "worker_refused"],
    ["an unknown error", new Error(MARKER, { cause: MARKER }), 503, "worker_refused"],
  ])("answers %s without showing the original", async (_what, error, status, code) => {
    await startServer();
    store.mockRejectedValue(error);
    const call = new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r");
    expect(await failure(call)).toMatchObject({ code, status });
    expect(logged.join()).not.toContain(MARKER);
  });
});

describe("when the worker does not answer", () => {
  it("fails at once when it is down, stopped or killed", async () => {
    const client = new WorkerCallClient(configWith());
    const code = async () => (await failure(client.storeFormSecret(formSecret(), "r"))).code;
    expect(await code()).toBe("worker_unreachable");
    await (await startServer()).onModuleDestroy();
    expect(await code()).toBe("worker_unreachable");
    await leaveOldSocket();
    expect(await code()).toBe("worker_unreachable");
  });

  it("gives up after 10 seconds, and the worker notices", async () => {
    await startServer();
    let callerGone: AbortSignal | undefined;
    store.mockImplementation((_t, _p, _v, call) => {
      callerGone = call.callerGone;
      return new Promise((resolve) => setTimeout(() => resolve(DONE), 300));
    });
    const wait = vi.spyOn(AbortSignal, "timeout");
    await new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r");
    expect(wait).toHaveBeenCalledWith(10_000);

    const call = new WorkerCallClient(configWith(), 50).storeFormSecret(formSecret(), "r");
    expect((await failure(call)).code).toBe("worker_timeout");
    await vi.waitFor(() => expect(callerGone!.aborted).toBe(true));
  });

  it("says so when the calls are not set up", async () => {
    const call = new WorkerCallClient(null).storeFormSecret(formSecret(), "r");
    expect((await failure(call)).code).toBe("worker_not_set_up");
    await new WorkerCallServer(null, { store }).onModuleInit();
    expect(logged.join()).toContain("WORKER_CALL_SOCKET");
  });
});

/** A socket file whose process was killed, as after "podman kill". */
async function leaveOldSocket(): Promise<void> {
  const script = `require("node:net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  expect(existsSync(path)).toBe(true);
}

describe("the socket", () => {
  it("replaces an old file that nobody answers on", async () => {
    await leaveOldSocket();
    await startServer();
    await new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r");
    expect(store).toHaveBeenCalledOnce();
  });

  it("stops a second worker with a clear message, and the first goes on", async () => {
    await startServer();
    await expect(startServer()).rejects.toThrow(
      new WorkerSocketError(
        `Another worker already answers on ${path}. Stop it before you start this one`,
      ),
    );
    await new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r");
    expect(store).toHaveBeenCalledOnce();
  });

  it("never removes something that is not a socket", async () => {
    writeFileSync(path, "keep me");
    await expect(startServer()).rejects.toThrow("is not a socket");
    expect(existsSync(path)).toBe(true);
  });

  it("names the problem when the folder is missing", async () => {
    path = join(dir, "none", "worker.sock");
    await expect(startServer()).rejects.toThrow(/Cannot open the socket .* \(\w+\)/);
  });

  it("can be used by another user, whom the key then checks", async () => {
    await startServer();
    expect(statSync(path).mode & 0o666).toBe(0o666);
  });

  it("finishes a call in progress when the worker stops, and removes the file", async () => {
    const server = await startServer();
    store.mockImplementation(async () => {
      await sleep(200);
      return DONE;
    });
    const call = new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r");
    await vi.waitFor(() => expect(store).toHaveBeenCalled());
    await server.onModuleDestroy();
    expect(await call).toEqual(DONE);
    expect(existsSync(path)).toBe(false);
  });

  it("does not wait forever for a call when the worker stops", async () => {
    const server = await startServer(50);
    store.mockImplementation(() => new Promise(() => undefined));
    const call = failure(new WorkerCallClient(configWith()).storeFormSecret(formSecret(), "r"));
    await vi.waitFor(() => expect(store).toHaveBeenCalled());
    await server.onModuleDestroy();
    expect((await call).code).toBe("worker_unreachable");
  });
});
