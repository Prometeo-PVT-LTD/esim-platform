import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ORIGIN_REFUSED, OriginCheckMiddleware } from "../src/core/http/origin-check.middleware.js";
import { loadConfig } from "../src/core/config/config.js";
import { clearAuthCookies, readCookie, setAuthCookies } from "../src/modules/auth/cookies.js";

/** Records what is written to a response. */
function fakeResponse() {
  const headers: Record<string, unknown> = {};
  let body = "";
  const res = {
    statusCode: 200,
    setHeader: (name: string, value: unknown) => {
      headers[name.toLowerCase()] = value;
    },
    end: (text: string) => {
      body = text;
    },
  };
  return {
    res: res as unknown as ServerResponse,
    headers,
    body: () => body,
    status: () => res.statusCode,
  };
}

const request = (headers: Record<string, string>, method = "GET") =>
  ({ headers, method }) as unknown as IncomingMessage;

describe("auth cookies", () => {
  const tokens = {
    accessToken: "a.b.c",
    accessMaxAge: 900,
    refreshToken: "id.secret",
    refreshMaxAge: 43_199.6,
  };

  it("are HttpOnly, SameSite=Strict, Path=/ and Secure outside development", () => {
    const { res, headers } = fakeResponse();
    setAuthCookies(res, tokens, { secure: true });
    expect(headers["set-cookie"]).toEqual([
      "platform_access=a.b.c; Path=/; Max-Age=900; HttpOnly; SameSite=Strict; Secure",
      "platform_refresh=id.secret; Path=/; Max-Age=43199; HttpOnly; SameSite=Strict; Secure",
    ]);
  });

  it("are not Secure in development (plain http on this machine)", () => {
    const { res, headers } = fakeResponse();
    setAuthCookies(res, tokens, { secure: false });
    expect((headers["set-cookie"] as string[]).every((c) => !c.includes("Secure"))).toBe(true);
  });

  it("are deleted with Max-Age=0", () => {
    const { res, headers } = fakeResponse();
    clearAuthCookies(res, { secure: true });
    expect(headers["set-cookie"]).toEqual([
      "platform_access=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure",
      "platform_refresh=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure",
    ]);
  });

  it("are read from the Cookie header", () => {
    const req = request({ cookie: "other=1; platform_access=a.b.c;platform_refresh=x.y" });
    expect(readCookie(req, "platform_access")).toBe("a.b.c");
    expect(readCookie(req, "platform_refresh")).toBe("x.y");
    expect(readCookie(req, "missing")).toBeNull();
    expect(readCookie(request({ cookie: "platform_access=" }), "platform_access")).toBeNull();
    expect(readCookie(request({}), "platform_access")).toBeNull();
  });
});

describe("OriginCheckMiddleware", () => {
  const middleware = new OriginCheckMiddleware(
    loadConfig({ APP_ENV: "development", ADMIN_APP_ORIGIN: "http://localhost:3100" }),
  );

  function run(method: string, headers: Record<string, string>) {
    const fake = fakeResponse();
    let passed = false;
    middleware.use(request(headers, method), fake.res, () => {
      passed = true;
    });
    return { passed, status: fake.status(), body: fake.body() };
  }

  it.each(["POST", "PUT", "PATCH", "DELETE"])("lets %s through from the admin app", (method) => {
    expect(run(method, { origin: "http://localhost:3100" }).passed).toBe(true);
  });

  it.each([
    ["no Origin", {}],
    ["another site", { origin: "https://evil.example" }],
    ["another port", { origin: "http://localhost:3101" }],
    ["a trailing slash", { origin: "http://localhost:3100/" }],
    ["null", { origin: "null" }],
  ])("refuses a POST with %s", (_case, headers) => {
    const result = run("POST", headers);
    expect(result).toEqual({
      passed: false,
      status: 403,
      body: JSON.stringify({ message: ORIGIN_REFUSED }),
    });
  });

  it.each(["GET", "HEAD", "OPTIONS"])("does not check %s", (method) => {
    expect(run(method, {}).passed).toBe(true);
  });
});
