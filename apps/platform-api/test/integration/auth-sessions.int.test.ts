import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requiresMfa } from "../../src/modules/permissions/authorize.js";
import { permissionCodesForRole } from "../../src/modules/permissions/permission-codes.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `203.0.113.${(ipCounter += 1)}`;

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

/** A full sign-in. Returns the cookies set, and the session id. */
async function signIn(staff: TestStaff): Promise<{ jar: Jar; sessionId: string }> {
  const ip = newIp();
  const first = await t.post(
    "/auth/sign-in",
    { username: staff.username, password: staff.password },
    { ip },
  );
  const done = await t.post(
    "/auth/sign-in/code",
    { mfaToken: first.body.mfaToken, code: staff.code() },
    { ip },
  );
  expect(done.status).toBe(200);
  const jar = done.cookies;
  return { jar, sessionId: (jar.platform_refresh as string).split(".")[0] as string };
}

const me = (jar: Jar) => t.request("GET", "/auth/me", { cookies: jar });
const refresh = (jar: Jar) => t.request("POST", "/auth/refresh", { cookies: jar });

async function session(id: string) {
  const { rows } = await t.client.query<{
    revoked_at: Date | null;
    last_used_at: Date;
    expires_at: Date;
    created_at: Date;
    refresh_token_hash: string;
    ip: string | null;
    user_agent: string | null;
  }>(
    "SELECT revoked_at, last_used_at, expires_at, created_at, refresh_token_hash, host(ip) AS ip, user_agent FROM platform_session WHERE id = $1",
    [id],
  );
  return rows[0];
}

describe("signing in", () => {
  it("sets both cookies HttpOnly and SameSite=Strict (not Secure in development)", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const first = await t.post(
      "/auth/sign-in",
      { username: staff.username, password: staff.password },
      { ip },
    );
    const done = await t.post(
      "/auth/sign-in/code",
      { mfaToken: first.body.mfaToken, code: staff.code() },
      { ip },
    );
    expect(done.setCookies).toHaveLength(2);
    expect(done.setCookies[0]).toMatch(
      /^platform_access=[\w-]+\.[\w-]+\.[\w-]+; Path=\/; Max-Age=900; HttpOnly; SameSite=Strict$/,
    );
    expect(done.setCookies[1]).toMatch(
      /^platform_refresh=[0-9a-f-]{36}\.[\w-]{43}; Path=\/; Max-Age=43200; HttpOnly; SameSite=Strict$/,
    );
    expect(done.text).not.toContain(done.cookies.platform_access);
  });

  it("stores the session with only a hash of the refresh token, and 12 hours to live", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    const row = await session(sessionId);
    const secret = (jar.platform_refresh as string).split(".")[1] as string;
    expect(row?.refresh_token_hash).not.toContain(secret);
    expect(row?.created_at.toISOString()).toBe(t.clock.now().toISOString());
    expect(row?.expires_at.getTime()).toBe(t.clock.now().getTime() + 12 * 3_600_000);
    expect(row?.ip).toMatch(/^203\.0\.113\.\d+$/);
  });
});

describe("GET /auth/me", () => {
  it("returns the staff member and their role's permissions", async () => {
    const staff = await t.createStaff({ role: "billing" });
    const { jar } = await signIn(staff);
    const reply = await me(jar);
    expect(reply.status).toBe(200);
    const expected = [...permissionCodesForRole("billing")]
      .sort()
      .map((code) => ({ code, requiresMfa: requiresMfa(code) }));
    expect(reply.body).toEqual({
      id: staff.id,
      name: staff.name,
      username: staff.username,
      role: "billing",
      permissions: expected,
      mfaVerifiedUntil: null,
    });
  });

  it("refuses no cookie, a made-up token and an expired token", async () => {
    const staff = await t.createStaff();
    const { jar } = await signIn(staff);
    expect((await me({})).status).toBe(401);
    expect((await me({ platform_access: "made-up-token" })).text).toBe(
      '{"message":"Not signed in"}',
    );
    t.clock.advance({ minutes: 15 });
    expect((await me(jar)).status).toBe(401);
  });

  it("refuses at once when the user is disabled or the session revoked", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    expect((await me(jar)).status).toBe(200);
    await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [staff.id]);
    expect((await me(jar)).status).toBe(401);
    await t.client.query("UPDATE platform_user SET status = 'active' WHERE id = $1", [staff.id]);
    expect((await me(jar)).status).toBe(200);
    await t.client.query("UPDATE platform_session SET revoked_at = now() WHERE id = $1", [
      sessionId,
    ]);
    expect((await me(jar)).status).toBe(401);
  });
});

describe("POST /auth/refresh", () => {
  it("replaces both tokens on the same session", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    const before = await session(sessionId);
    t.clock.advance({ minutes: 10 });

    const reply = await refresh(jar);
    expect(reply.status).toBe(204);
    expect(reply.cookies.platform_refresh).not.toBe(jar.platform_refresh);
    expect(reply.cookies.platform_refresh?.startsWith(`${sessionId}.`)).toBe(true);
    expect(reply.cookies.platform_access).not.toBe(jar.platform_access);
    const after = await session(sessionId);
    expect(after?.refresh_token_hash).not.toBe(before?.refresh_token_hash);
    expect(after?.last_used_at.toISOString()).toBe(t.clock.now().toISOString());
    expect((await me(reply.cookies)).status).toBe(200);
  });

  it("revokes the whole session when an old refresh token comes back", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    const renewed = (await refresh(jar)).cookies;

    const reused = await refresh(jar);
    expect(reused.status).toBe(401);
    expect(reused.cookies).toEqual({ platform_access: "", platform_refresh: "" });
    expect((await session(sessionId))?.revoked_at).not.toBeNull();
    // the current tokens stop working too
    expect((await refresh(renewed)).status).toBe(401);
    expect((await me(renewed)).status).toBe(401);
  });

  it("ends a session idle for more than 30 minutes", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    t.clock.advance({ minutes: 30, seconds: 1 });
    expect((await refresh(jar)).status).toBe(401);
    expect((await session(sessionId))?.revoked_at?.toISOString()).toBe(t.clock.now().toISOString());
  });

  it("ends a session 12 hours after sign-in, however active", async () => {
    const staff = await t.createStaff();
    const signedIn = await signIn(staff);
    let jar = signedIn.jar;
    const { sessionId } = signedIn;
    // refresh every 10 minutes up to 11 h 50 min
    for (let i = 0; i < 71; i += 1) {
      t.clock.advance({ minutes: 10 });
      const reply = await refresh(jar);
      expect(reply.status).toBe(204);
      jar = reply.cookies;
    }
    t.clock.advance({ minutes: 9, seconds: 59 });
    expect((await me(jar)).status).toBe(200);
    // at 12 h the access token is still within its 15 minutes, but the session is over
    t.clock.advance({ seconds: 1 });
    expect((await me(jar)).status).toBe(401);
    expect((await refresh(jar)).status).toBe(401);
    expect((await session(sessionId))?.revoked_at).not.toBeNull();
  });

  it("refuses with no cookie or a made-up one", async () => {
    expect((await refresh({})).status).toBe(401);
    expect((await refresh({ platform_refresh: "made-up" })).status).toBe(401);
    expect(
      (
        await refresh({
          platform_refresh: `0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.${"a".repeat(43)}`,
        })
      ).status,
    ).toBe(401);
  });
});

describe("POST /auth/sign-out", () => {
  it("revokes the session and deletes the cookies", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    const reply = await t.request("POST", "/auth/sign-out", { cookies: jar });
    expect(reply.status).toBe(204);
    expect(reply.setCookies.every((c) => c.includes("Max-Age=0"))).toBe(true);
    expect((await session(sessionId))?.revoked_at).not.toBeNull();
    expect((await me(jar)).status).toBe(401);
    expect((await refresh(jar)).status).toBe(401);
  });

  it("works with only the refresh cookie, after the access token expired", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    t.clock.advance({ minutes: 20 });
    await t.request("POST", "/auth/sign-out", {
      cookies: { platform_refresh: jar.platform_refresh as string },
    });
    expect((await session(sessionId))?.revoked_at).not.toBeNull();
  });

  it("answers 204 even with no session", async () => {
    expect((await t.request("POST", "/auth/sign-out")).status).toBe(204);
  });
});

describe("the Origin check", () => {
  it("refuses state-changing requests from anywhere but the admin app", async () => {
    for (const origin of [null, "https://evil.example", "http://localhost:3101"]) {
      const reply = await t.post(
        "/auth/sign-in",
        { username: "x", password: "y" },
        { origin, ip: newIp() },
      );
      expect(reply.status).toBe(403);
      expect(reply.body).toEqual({ message: "The request did not come from the admin app" });
    }
    expect((await t.request("POST", "/auth/refresh", { origin: null })).status).toBe(403);
  });

  it("covers every route, not only /auth", async () => {
    expect((await t.request("POST", "/health", { origin: null })).status).toBe(403);
    expect((await t.request("DELETE", "/no-such-path", { origin: null })).status).toBe(403);
    expect((await t.request("POST", "/no-such-path")).status).toBe(404);
  });

  it("does not check GET requests", async () => {
    const staff = await t.createStaff();
    const { jar } = await signIn(staff);
    expect((await t.request("GET", "/auth/me", { cookies: jar, origin: null })).status).toBe(200);
  });
});
