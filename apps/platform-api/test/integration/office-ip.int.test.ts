import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_DENIED } from "../../src/modules/permissions/access-errors.js";
import { type AuthApp, startAuthApp } from "./auth-app.js";

const FORBIDDEN_BODY = { error: { code: "forbidden", message: ACCESS_DENIED } };
const AGENT = "office-ip-test-agent";
let requestCounter = 0;
const newRequestId = () => `office-${(requestCounter += 1)}`;
let outsideCounter = 0;
/** A new address outside the office list for each test, so audit memories do not overlap. */
const outsideIp = () => `192.0.2.${(outsideCounter += 1)}`;

const OFFICE_IP = "198.18.5.20";

async function deniedRows(t: AuthApp, ip: string) {
  const { rows } = await t.client.query<{
    action: string;
    platform_user_id: string | null;
    details: Record<string, unknown>;
  }>(
    "SELECT action, platform_user_id::text, details FROM platform_audit_event WHERE action = 'auth.ip_denied' AND details->>'ip' = $1 ORDER BY created_at, id",
    [ip],
  );
  return rows;
}

describe("with an office list (the admin app is a trusted proxy)", () => {
  let t: AuthApp;

  beforeAll(async () => {
    t = await startAuthApp({ env: { ADMIN_ALLOWED_IPS: "198.18.5.0/24,2001:db8::1" } });
  });

  afterAll(async () => {
    await t?.close();
  });

  it("an office address can sign in and use the API", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, OFFICE_IP);
    const me = await t.request("GET", "/auth/me", { cookies: jar, ip: "2001:db8::1" });
    expect(me.status).toBe(200);
  });

  it("an outside address is refused everywhere: public routes, signed-in routes and unknown paths", async () => {
    const ip = outsideIp();
    const signIn = await t.post("/auth/sign-in", { username: "a.b", password: "made-up" }, { ip });
    expect(signIn.status).toBe(403);
    expect(signIn.body).toEqual(FORBIDDEN_BODY);
    for (const path of ["/auth/me", "/auth/setup/made-up", "/no-such-path"]) {
      const reply = await t.request("GET", path, { ip });
      expect(reply.status).toBe(403);
      expect(reply.body).toEqual(FORBIDDEN_BODY);
    }
  });

  it("is checked before the Origin check", async () => {
    const reply = await t.request("POST", "/auth/sign-in", { ip: outsideIp(), origin: null });
    expect(reply.body).toEqual(FORBIDDEN_BODY);
  });

  it("a signed-in staff member is refused once they are outside the office", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, OFFICE_IP);
    const reply = await t.request("GET", "/auth/me", { cookies: jar, ip: outsideIp() });
    expect(reply.status).toBe(403);
    expect(reply.body).toEqual(FORBIDDEN_BODY);
  });

  it("GET /health is open to every address; other methods on it are not", async () => {
    const ip = outsideIp();
    expect((await t.request("GET", "/health", { ip })).status).toBe(200);
    expect((await t.request("GET", "/health?x=1", { ip })).status).toBe(200);
    expect((await t.request("POST", "/health", { ip })).status).toBe(403);
  });

  it("writes one auth.ip_denied row per IP per 15 minutes", async () => {
    const ip = outsideIp();
    const other = outsideIp();
    for (let i = 0; i < 3; i += 1) {
      await t.request("GET", "/auth/me", { ip, headers: { "user-agent": AGENT } });
    }
    await t.request("GET", "/auth/me", { ip: other });
    expect(await deniedRows(t, ip)).toEqual([
      {
        action: "auth.ip_denied",
        platform_user_id: null,
        details: { actor: "unknown", method: "GET", ip, userAgent: AGENT },
      },
    ]);
    expect(await deniedRows(t, other)).toHaveLength(1);

    t.clock.advance({ minutes: 14, seconds: 59 });
    await t.request("GET", "/auth/me", { ip });
    expect(await deniedRows(t, ip)).toHaveLength(1);
    t.clock.advance({ seconds: 1 });
    await t.request("POST", "/auth/sign-in", { ip });
    const rows = await deniedRows(t, ip);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.details.method).toBe("POST");
  });

  it("never records the path, which can hold a setup link's token", async () => {
    const ip = outsideIp();
    const requestId = newRequestId();
    await t.request("GET", "/auth/setup/made-up-setup-token-value?x=made-up-query", {
      ip,
      requestId,
    });
    const text = JSON.stringify(await deniedRows(t, ip));
    expect(text).toContain("auth.ip_denied");
    expect(text).not.toContain("made-up-setup-token-value");
    expect(text).not.toContain("made-up-query");
  });

  it("only the right-most address of X-Forwarded-For counts: a spoofed left part is ignored", async () => {
    const reply = await t.request("GET", "/auth/setup/made-up", {
      ip: `${OFFICE_IP}, ${outsideIp()}`,
    });
    expect(reply.status).toBe(403);
  });
});

describe("with no trusted proxy, X-Forwarded-For is ignored", () => {
  let t: AuthApp;

  beforeAll(async () => {
    // The connection comes from 127.0.0.1, which is not trusted here.
    t = await startAuthApp({ env: { ADMIN_ALLOWED_IPS: OFFICE_IP, TRUSTED_PROXIES: "" } });
  });

  afterAll(async () => {
    await t?.close();
  });

  it("claiming the office address in the header does not get in", async () => {
    const reply = await t.request("GET", "/auth/setup/made-up", { ip: OFFICE_IP });
    expect(reply.status).toBe(403);
    expect(await deniedRows(t, "127.0.0.1")).toHaveLength(1);
    expect(await deniedRows(t, OFFICE_IP)).toEqual([]);
  });
});

describe("with the connection's own address in the list", () => {
  let t: AuthApp;

  beforeAll(async () => {
    t = await startAuthApp({ env: { ADMIN_ALLOWED_IPS: "127.0.0.1", TRUSTED_PROXIES: "" } });
  });

  afterAll(async () => {
    await t?.close();
  });

  it("an outside address in the header does not lock it out either", async () => {
    const reply = await t.request("GET", "/auth/setup/made-up", { ip: outsideIp() });
    expect(reply.status).toBe(404);
  });
});

describe("in development with an empty list", () => {
  let t: AuthApp;

  beforeAll(async () => {
    t = await startAuthApp();
  });

  afterAll(async () => {
    await t?.close();
  });

  it("the check is off", async () => {
    const ip = outsideIp();
    expect((await t.request("GET", "/auth/setup/made-up", { ip })).status).toBe(404);
    expect(await deniedRows(t, ip)).toEqual([]);
  });
});
