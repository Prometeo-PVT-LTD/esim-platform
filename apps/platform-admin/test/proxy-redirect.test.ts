import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { config, proxy } from "../proxy.js";

describe("proxy.ts: no session cookie, no signed-in page", () => {
  it("sends a browser without the session cookie to /sign-in", () => {
    const response = proxy(new NextRequest("http://localhost:3100/staff"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("http://localhost:3100/sign-in");
  });

  it("lets a browser with the session cookie through", () => {
    const response = proxy(
      new NextRequest("http://localhost:3100/staff", {
        headers: { cookie: "platform_refresh=made-up-value" },
      }),
    );
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("does not run for the API proxy, Next's files, sign-in or setup", () => {
    const pattern = new RegExp(`^${config.matcher[0]}$`);
    for (const path of ["/", "/staff", "/staff/abc", "/account"]) {
      expect(pattern.test(path), path).toBe(true);
    }
    for (const path of [
      "/api/auth/me",
      "/_next/static/chunk.js",
      "/sign-in",
      "/setup/made-up-token",
      "/setup",
      "/favicon.ico",
    ]) {
      expect(pattern.test(path), path).toBe(false);
    }
  });
});
