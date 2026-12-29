import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ContainerSpec,
  joinLogFrames,
  PodmanClient,
} from "../src/modules/deploy/podman/podman-client.js";
import {
  PodmanError,
  PodmanNotFoundError,
  PodmanTimeoutError,
  PodmanUnavailableError,
} from "../src/modules/deploy/podman/podman-errors.js";

const SECRET = "made-up-secret-value-91c4";

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
}

let dir: string;
let server: Server;
let client: PodmanClient;
let seen: Seen[];
let answer: (req: IncomingMessage, res: ServerResponse) => void;

const reply = (status: number, body: unknown = "") => {
  answer = (_req, res) => {
    res.statusCode = status;
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "podman-"));
  seen = [];
  reply(200, {});
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url!, "http://podman");
      seen.push({
        method: req.method!,
        path: url.pathname,
        query: url.searchParams,
        body: Buffer.concat(chunks).toString(),
      });
      answer(req, res);
    });
  });
  const socket = join(dir, "s");
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  client = new PodmanClient(socket);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

async function failure(call: Promise<unknown>): Promise<PodmanError> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PodmanError);
  return error as PodmanError;
}

const SPEC: ContainerSpec = {
  name: "strata-test-api",
  image: "localhost/fake:dev",
  command: ["node", "main.js"],
  env: { TENANT_ID: "id" },
  labels: { "strata.managed": "true" },
  user: "1000:1000",
  network: "net",
  restartPolicy: "always",
  secrets: [
    { source: "strata-test-db-url", target: "database_url", uid: 1000, gid: 1000, mode: 0o400 },
  ],
  healthCheck: {
    command: ["true"],
    intervalSeconds: 30,
    timeoutSeconds: 5,
    startPeriodSeconds: 10,
    retries: 3,
  },
};

describe("requests", () => {
  it("sends a secret's value only in the body", async () => {
    await client.createSecret("strata-test-db-url", SECRET, { a: "b" });
    const [call] = seen;
    expect(call).toMatchObject({
      method: "POST",
      path: "/v4.0.0/libpod/secrets/create",
      body: SECRET,
    });
    expect(Object.fromEntries(call!.query)).toEqual({
      name: "strata-test-db-url",
      labels: '{"a":"b"}',
    });
  });

  it("asks to replace only in replaceSecret", async () => {
    await client.replaceSecret("strata-test-db-url", SECRET, {});
    expect(seen[0]!.query.get("replace")).toBe("true");
  });

  it("encodes names, so they cannot change the path", async () => {
    reply(404);
    await client.removeContainer("../secrets/x?force=no#y");
    expect(seen[0]!.path).toBe("/v4.0.0/libpod/containers/..%2Fsecrets%2Fx%3Fforce%3Dno%23y");
    expect(seen[0]!.query.get("force")).toBe("true");
  });

  it("creates containers without privileges, capabilities or ports", async () => {
    reply(201, { Id: "abc" });
    expect(await client.createContainer(SPEC)).toBe("abc");
    const body = JSON.parse(seen[0]!.body);
    expect(body).toMatchObject({
      user: "1000:1000",
      privileged: false,
      no_new_privileges: true,
      cap_drop: ["ALL"],
      restart_policy: "always",
      networks: { net: {} },
      secrets: [
        { Source: "strata-test-db-url", Target: "database_url", UID: 1000, GID: 1000, Mode: 0o400 },
      ],
      healthconfig: { Test: ["CMD", "true"], Interval: 30e9, Timeout: 5e9, Retries: 3 },
    });
    expect(body).not.toHaveProperty("portmappings");
    expect(body).not.toHaveProperty("publish_image_ports");
  });
});

describe("answers", () => {
  it("returns null for a missing secret or container", async () => {
    reply(404);
    expect(await client.inspectSecret("x")).toBeNull();
    expect(await client.readSecretValue("x")).toBeNull();
    expect(await client.inspectContainer("x")).toBeNull();
    expect(await client.imageExists("x")).toBe(false);
    expect(await client.networkExists("x")).toBe(false);
  });

  it("ignores a match on the start of an id", async () => {
    reply(200, { ID: "abc123", Spec: { Name: "other" }, SecretData: SECRET });
    expect(await client.inspectSecret("abc")).toBeNull();
    expect(await client.readSecretValue("abc")).toBeNull();
    reply(200, { Id: "abc123", Name: "other", RestartCount: 0, Config: {}, State: {} });
    expect(await client.inspectContainer("abc")).toBeNull();
  });

  it("takes the newer of a secret's two dates, and null when there is none", async () => {
    const old = "2027-01-01T00:00:00Z";
    const recent = "2027-01-02T00:00:00.123456789+01:00";
    const unset = "0001-01-01T00:00:00Z";
    for (const [CreatedAt, UpdatedAt, expected] of [
      [old, recent, "2027-01-01T23:00:00.123Z"],
      [recent, unset, "2027-01-01T23:00:00.123Z"],
      [unset, unset, undefined],
      [undefined, "rubbish", undefined],
    ]) {
      reply(200, { ID: "abc", CreatedAt, UpdatedAt, Spec: { Name: "x" } });
      expect((await client.inspectSecret("x"))?.changedAt?.toISOString()).toBe(expected);
    }
  });

  it("accepts removing, stopping and starting twice", async () => {
    reply(404);
    await client.removeSecret("x");
    await client.removeContainer("x");
    await client.stopContainer("x");
    reply(304);
    await client.startContainer("x");
    await client.stopContainer("x");
  });

  it("notices a failed pull that Podman answers with 200", async () => {
    reply(200, '{"stream":"Trying"}\n{"error":"denied: made-up detail"}\n');
    const error = await failure(client.pullImage("ghcr.io/example/x:v1.0.0"));
    expect(error.message).toBe(
      "Podman could not pull image ghcr.io/example/x:v1.0.0: the download failed",
    );
    reply(200, '{"images":["sha"],"id":"sha"}\n');
    await client.pullImage("ghcr.io/example/x:v1.0.0");
  });

  it.each([
    [200, { Status: "healthy" }, "healthy"],
    [200, { Status: "starting" }, "starting"],
    [200, { Status: "unhealthy" }, "unhealthy"],
    [200, { Status: "stopped" }, "unhealthy"],
    [409, {}, "not-running"],
  ])("reads health answer %i %j as %s", async (status, body, expected) => {
    reply(status, body);
    expect(await client.checkHealth("x")).toBe(expected);
  });

  it("reads the exit code as text or as a number", async () => {
    reply(200, "3");
    expect(await client.waitForExit("x", 1000)).toBe(3);
    reply(200, '"3"');
    expect(await client.waitForExit("x", 1000)).toBe(3);
  });

  it("joins log frames and ignores a cut-off header", () => {
    const frame = (stream: number, text: string) => {
      const header = Buffer.alloc(8);
      header[0] = stream;
      header.writeUInt32BE(Buffer.byteLength(text), 4);
      return Buffer.concat([header, Buffer.from(text)]);
    };
    const body = Buffer.concat([frame(1, "één\n"), frame(2, "two\n"), Buffer.from([1, 0])]);
    expect(joinLogFrames(body)).toBe("één\ntwo\n");
  });
});

describe("errors", () => {
  it("names the action and resource, never the request body or Podman's text", async () => {
    // A server that repeats the request, as a badly written error message would.
    reply(500, { message: `cannot store ${SECRET}`, cause: SECRET });
    const errors = [
      await failure(client.createSecret("strata-test-db-url", SECRET, {})),
      await failure(client.replaceSecret("strata-test-db-url", SECRET, {})),
      await failure(client.readSecretValue("strata-test-db-url")),
      await failure(client.createContainer({ ...SPEC, env: { X: SECRET } })),
    ];
    expect(errors[0]!.message).toBe(
      "Podman could not create secret strata-test-db-url: Podman answered with HTTP 500",
    );
    expect(errors[0]!.status).toBe(500);
    for (const error of errors) {
      expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(SECRET);
      expect(JSON.stringify(error)).not.toContain(SECRET);
    }
  });

  it("does not quote an answer it cannot read", async () => {
    reply(200, `{"SecretData":"${SECRET}"`);
    const error = await failure(client.readSecretValue("x"));
    expect(inspect(error, { depth: 10 })).not.toContain(SECRET);
    expect(error.message).toContain("not valid JSON");
  });

  it("reports a missing container as not found", async () => {
    reply(404);
    expect(await failure(client.startContainer("x"))).toBeInstanceOf(PodmanNotFoundError);
  });

  it("reports a name that is taken", async () => {
    reply(409);
    expect((await failure(client.createContainer(SPEC))).status).toBe(409);
  });

  it("gives up when Podman does not answer", async () => {
    answer = () => undefined;
    const error = await failure(client.waitForExit("x", 50));
    expect(error).toBeInstanceOf(PodmanTimeoutError);
    expect(error.message).toBe(
      "Podman could not wait for container x: no answer after 0.05 seconds",
    );
  });

  it("says when the socket cannot be reached", async () => {
    const error = await failure(new PodmanClient(join(dir, "missing")).version());
    expect(error).toBeInstanceOf(PodmanUnavailableError);
    expect(error.message).toContain("cannot reach its socket (ENOENT)");
  });

  it("says when the connection breaks", async () => {
    answer = (req) => req.socket.destroy();
    expect(await failure(client.version())).toBeInstanceOf(PodmanUnavailableError);
  });
});
