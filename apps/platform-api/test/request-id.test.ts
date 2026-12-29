import { Controller, Get, type INestApplication, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiModule } from "../src/api.module.js";
import {
  normalizeRequestId,
  RequestId,
  requestIdOf,
  setupRequestId,
} from "../src/core/request-id.js";
import { Public } from "../src/modules/permissions/access.decorators.js";
import { setupSwagger } from "../src/swagger.js";
import { loadTestSettings, TempSecretFolder } from "./test-settings.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("normalizeRequestId", () => {
  it.each(["req-1", "a", "x".repeat(200), "!~#$%&'*+-.^_`|"])("keeps %j", (value) => {
    expect(normalizeRequestId(value)).toBe(value);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["too long", "x".repeat(201)],
    ["with a space", "req 1"],
    ["with a line break", "req-1\n"],
    ["not ASCII", "réq-1"],
    ["a list", ["a", "b"]],
  ])("replaces a value that is %s with a new UUID", (_case, value) => {
    expect(normalizeRequestId(value as string | string[] | undefined)).toMatch(UUID);
  });
});

/** Exists only in this test. */
@Controller("test-only")
class TestOnlyController {
  @Get("id")
  @Public()
  id(@RequestId() id: string) {
    return { id };
  }

  @Get("fails")
  @Public()
  fails() {
    throw new Error("made-up failure");
  }

  @Post("body")
  @Public()
  body() {
    return {};
  }
}

describe("every platform-api route", () => {
  let app: INestApplication;
  let folder: TempSecretFolder;
  let url: string;

  beforeAll(async () => {
    vi.stubEnv("SWAGGER_ENABLED", "true");
    folder = new TempSecretFolder();
    const module = await Test.createTestingModule({
      imports: [ApiModule.forRoot(loadTestSettings(folder))],
      controllers: [TestOnlyController],
    }).compile();
    app = module.createNestApplication({ logger: false });
    setupRequestId(app);
    setupSwagger(app);
    await app.listen(0, "127.0.0.1");
    url = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    folder?.remove();
    vi.unstubAllEnvs();
  });

  const badJson = {
    method: "POST",
    body: "{wrong",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3100" },
  };

  it.each<[string, number, RequestInit]>([
    ["/health", 200, {}],
    ["/docs", 200, {}],
    ["/docs-json", 200, {}],
    ["/no-such-path", 404, {}],
    ["/test-only/body", 400, badJson],
    ["/test-only/fails", 500, {}],
  ])("%s (%i) returns the id sent, or a new one", async (path, status, init) => {
    const sent = await fetch(url + path, {
      ...init,
      headers: { ...init.headers, "X-Request-Id": "req-42" },
    });
    expect(sent.status).toBe(status);
    expect(sent.headers.get("x-request-id")).toBe("req-42");

    const missing = await fetch(url + path, init);
    expect(missing.status).toBe(status);
    expect(missing.headers.get("x-request-id")).toMatch(UUID);
  });

  it.each([
    ["empty", ""],
    ["too long", "x".repeat(201)],
    ["with a space", "req 1"],
    ["not ASCII", "réq-1"],
  ])("replaces an id that is %s", async (_case, value) => {
    const response = await fetch(`${url}/health`, { headers: { "X-Request-Id": value } });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toMatch(UUID);
  });

  it("replaces the id when the header is sent twice", async () => {
    const headers = new Headers();
    headers.append("X-Request-Id", "a");
    headers.append("X-Request-Id", "b");
    const response = await fetch(`${url}/health`, { headers });
    expect(response.headers.get("x-request-id")).toMatch(UUID);
  });

  it("makes a different id for each request", async () => {
    const ids = await Promise.all(
      Array.from({ length: 10 }, async () =>
        (await fetch(`${url}/health`)).headers.get("x-request-id"),
      ),
    );
    expect(new Set(ids).size).toBe(10);
  });

  it("gives controllers the same id as the response", async () => {
    const response = await fetch(`${url}/test-only/id`);
    expect(await response.json()).toEqual({ id: response.headers.get("x-request-id") });
  });

  it("is documented in Swagger", async () => {
    const spec = (await (await fetch(`${url}/docs-json`)).json()) as {
      paths: Record<string, { get: { parameters: unknown[] } }>;
    };
    expect(spec.paths["/health"]!.get.parameters).toContainEqual(
      expect.objectContaining({ name: "X-Request-Id", in: "header", required: false }),
    );
  });
});

describe("requestIdOf", () => {
  it("fails clearly when setupRequestId was not called", () => {
    expect(() => requestIdOf({})).toThrow("setupRequestId");
  });
});
