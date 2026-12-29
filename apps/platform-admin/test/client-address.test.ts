import http, { type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { GET } from "../app/api/[...path]/route.js";
import {
  clientAddress,
  installClientAddressHook,
  parseTrustedProxies,
} from "../client-address.mjs";

const NONE = parseTrustedProxies("");

describe("parseTrustedProxies", () => {
  it("accepts addresses and ranges, and empty", () => {
    const list = parseTrustedProxies(" 10.213.0.10, 10.0.0.0/8 ,fd00::/8");
    expect(list.check("10.213.0.10", "ipv4")).toBe(true);
    expect(list.check("10.1.2.3", "ipv4")).toBe(true);
    expect(list.check("fd00::1", "ipv6")).toBe(true);
    expect(list.check("192.0.2.1", "ipv4")).toBe(false);
    expect(parseTrustedProxies().check("10.213.0.10", "ipv4")).toBe(false);
  });

  it("names bad entries by position, never by value", () => {
    expect(() => parseTrustedProxies("10.213.0.10,proxy,10.0.0.0/33,1.2.3.4/8/1")).toThrow(
      "ADMIN_TRUSTED_PROXIES: entry 2, entry 3, entry 4 are not an IP address or CIDR range",
    );
  });
});

describe("clientAddress", () => {
  it("uses the connection's address when it is not a trusted proxy", () => {
    expect(clientAddress("192.0.2.7", "203.0.113.66", NONE)).toBe("192.0.2.7");
    expect(clientAddress("::ffff:192.0.2.7", undefined, NONE)).toBe("192.0.2.7");
  });

  it("from a trusted proxy, uses only the last address it added", () => {
    const trusted = parseTrustedProxies("10.213.0.0/24");
    expect(clientAddress("10.213.0.5", "203.0.113.66, 198.51.100.9", trusted)).toBe("198.51.100.9");
    expect(clientAddress("10.213.0.5", ["203.0.113.66", "198.51.100.9"], trusted)).toBe(
      "198.51.100.9",
    );
  });

  it("falls back to the connection when the trusted proxy sent nothing usable", () => {
    const trusted = parseTrustedProxies("10.213.0.5");
    expect(clientAddress("10.213.0.5", undefined, trusted)).toBe("10.213.0.5");
    expect(clientAddress("10.213.0.5", "unknown", trusted)).toBe("10.213.0.5");
  });
});

describe("the hook in front of the admin app", () => {
  let uninstall: (() => void) | undefined;
  const servers: Server[] = [];

  afterEach(async () => {
    uninstall?.();
    uninstall = undefined;
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function listen(server: Server): Promise<string> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** A stand-in platform API that records the headers it receives. */
  async function fakeApi(): Promise<{ url: string; received: () => IncomingHttpHeaders }> {
    let headers: IncomingHttpHeaders = {};
    const url = await listen(
      http.createServer((req, res) => {
        headers = req.headers;
        res.end("{}");
      }),
    );
    return { url, received: () => headers };
  }

  /** The admin app: the hook, then the real /api route handler. */
  async function adminApp(apiUrl: string, trustedProxies: string): Promise<string> {
    process.env.PLATFORM_API_URL = apiUrl;
    uninstall = installClientAddressHook(parseTrustedProxies(trustedProxies));
    return listen(
      http.createServer(async (req, res) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string") headers.set(name, value);
        }
        const response = await GET(new Request(`http://admin.test${req.url}`, { headers }));
        res.statusCode = response.status;
        res.end(await response.text());
      }),
    );
  }

  it("never lets a browser-sent X-Forwarded-For reach the API", async () => {
    const api = await fakeApi();
    const admin = await adminApp(api.url, "");
    const response = await fetch(`${admin}/api/health`, {
      headers: {
        "x-forwarded-for": "203.0.113.66",
        forwarded: "for=203.0.113.66",
        "x-real-ip": "203.0.113.66",
      },
    });
    expect(response.status).toBe(200);
    expect(api.received()["x-forwarded-for"]).toBe("127.0.0.1");
    expect(api.received().forwarded).toBeUndefined();
    expect(api.received()["x-real-ip"]).toBeUndefined();
  });

  it("with ADMIN_TRUSTED_PROXIES set, uses the address that proxy added", async () => {
    const api = await fakeApi();
    // The test's own connections come from 127.0.0.1, standing in for the trusted proxy.
    const admin = await adminApp(api.url, "127.0.0.1");
    await fetch(`${admin}/api/health`, {
      headers: { "x-forwarded-for": "203.0.113.66, 198.51.100.9" },
    });
    expect(api.received()["x-forwarded-for"]).toBe("198.51.100.9");
  });
});
