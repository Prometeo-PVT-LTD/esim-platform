import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SESSION_NOT_FOUND } from "../../src/modules/auth/sessions.controller.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.20.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `own-sessions-${(requestCounter += 1)}`;
const AGENT = "own-sessions-test-agent";

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

const sessionIdOf = (jar: Jar) => (jar.platform_refresh as string).split(".")[0] as string;
const list = (jar: Jar) => t.request("GET", "/auth/sessions", { cookies: jar });
const me = (jar: Jar) => t.request("GET", "/auth/me", { cookies: jar });
const endOne = (jar: Jar, id: string, requestId?: string) =>
  t.request("DELETE", `/auth/sessions/${id}`, {
    cookies: jar,
    requestId,
    headers: { "user-agent": AGENT },
  });
const endOthers = (jar: Jar, requestId?: string) =>
  t.request("DELETE", "/auth/sessions?except=current", {
    cookies: jar,
    requestId,
    headers: { "user-agent": AGENT },
  });

/** Signs the same person in again. Each 2FA code works once, so the clock moves 30 s first. */
async function signInAgain(staff: TestStaff, ip = newIp()): Promise<Jar> {
  t.clock.advance({ seconds: 30 });
  return t.signIn(staff, ip);
}

async function auditRows(requestId: string) {
  const { rows } = await t.client.query<{
    action: string;
    platform_user_id: string | null;
    details: Record<string, unknown>;
  }>(
    "SELECT action, platform_user_id::text, details FROM platform_audit_event WHERE request_id = $1 ORDER BY created_at, id",
    [requestId],
  );
  return rows;
}

const listedIds = async (jar: Jar) =>
  ((await list(jar)).body.sessions as { id: string }[]).map((s) => s.id);

describe("GET /auth/sessions", () => {
  it("lists the user's open sessions, newest first, with the current one marked", async () => {
    const staff = await t.createStaff();
    const firstIp = newIp();
    const first = await t.signIn(staff, firstIp);
    const secondIp = newIp();
    const second = await signInAgain(staff, secondIp);

    const reply = await list(first);
    expect(reply.status).toBe(200);
    const sessions = reply.body.sessions as Record<string, unknown>[];
    expect(sessions.map((s) => [s.id, s.current, s.ip])).toEqual([
      [sessionIdOf(second), false, secondIp],
      [sessionIdOf(first), true, firstIp],
    ]);
    expect(Object.keys(sessions[0]!).sort()).toEqual(
      ["createdAt", "current", "expiresAt", "id", "ip", "lastUsedAt", "userAgent"].sort(),
    );
    const expiresIn =
      Date.parse(sessions[1]!.expiresAt as string) - Date.parse(sessions[1]!.createdAt as string);
    expect(expiresIn).toBe(12 * 60 * 60_000);

    // From the other session, the other one is current.
    const fromSecond = (await list(second)).body.sessions as { id: string; current: boolean }[];
    expect(fromSecond.find((s) => s.current)?.id).toBe(sessionIdOf(second));
  });

  it("never contains a token or a token hash", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const { rows } = await t.client.query<{ refresh_token_hash: string }>(
      "SELECT refresh_token_hash FROM platform_session WHERE platform_user_id = $1",
      [staff.id],
    );
    const text = (await list(jar)).text;
    expect(rows).toHaveLength(1);
    expect(text).not.toContain(rows[0]!.refresh_token_hash);
    expect(text).not.toContain(jar.platform_access);
    expect(text).not.toContain((jar.platform_refresh as string).split(".")[1]);
    expect(text).not.toMatch(/token|hash/i);
  });

  it("leaves out ended, expired (12 hours) and idle (30 minutes) sessions, and other people's", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const revoked = await signInAgain(staff);
    const expired = await signInAgain(staff);
    const idle = await signInAgain(staff);
    const open = await signInAgain(staff);
    const someoneElse = await t.signIn(await t.createStaff(), newIp());

    const now = t.clock.now();
    await t.client.query("UPDATE platform_session SET revoked_at = $2 WHERE id = $1", [
      sessionIdOf(revoked),
      now,
    ]);
    await t.client.query("UPDATE platform_session SET expires_at = $2 WHERE id = $1", [
      sessionIdOf(expired),
      now,
    ]);
    await t.client.query("UPDATE platform_session SET last_used_at = $2 WHERE id = $1", [
      sessionIdOf(idle),
      new Date(now.getTime() - (30 * 60 + 1) * 1000),
    ]);

    expect(await listedIds(jar)).toEqual([sessionIdOf(open), sessionIdOf(jar)]);
    expect(await listedIds(jar)).not.toContain(sessionIdOf(someoneElse));
  });

  it("needs a signed-in session", async () => {
    expect((await t.request("GET", "/auth/sessions")).status).toBe(401);
  });
});

describe("DELETE /auth/sessions/{id}", () => {
  it("ends another of your sessions: its next request gets 401, and it is audited", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const other = await signInAgain(staff);
    const otherId = sessionIdOf(other);

    const requestId = newRequestId();
    const reply = await endOne(jar, otherId, requestId);
    expect(reply.status).toBe(204);
    expect(reply.setCookies).toEqual([]);

    expect((await me(other)).status).toBe(401);
    expect((await me(jar)).status).toBe(200);
    expect(await listedIds(jar)).toEqual([sessionIdOf(jar)]);
    expect(await auditRows(requestId)).toEqual([
      {
        action: "auth.session.revoked",
        platform_user_id: staff.id,
        details: {
          actor: "staff",
          sessionId: otherId,
          reason: "by_self",
          ip: "127.0.0.1",
          userAgent: AGENT,
        },
      },
    ]);
  });

  it("is safe to repeat: an own session already ended answers 204 and is not audited again", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const otherId = sessionIdOf(await signInAgain(staff));
    expect((await endOne(jar, otherId)).status).toBe(204);

    const requestId = newRequestId();
    expect((await endOne(jar, otherId, requestId)).status).toBe(204);
    expect(await auditRows(requestId)).toEqual([]);
  });

  it("ending the current session deletes the cookies, as sign-out does", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const reply = await endOne(jar, sessionIdOf(jar));
    expect(reply.status).toBe(204);
    expect(reply.cookies).toEqual({ platform_access: "", platform_refresh: "" });
    expect((await me(jar)).status).toBe(401);
  });

  it("an idle session that is no longer listed can still be ended by id", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const idleId = sessionIdOf(await signInAgain(staff));
    await t.client.query("UPDATE platform_session SET last_used_at = $2 WHERE id = $1", [
      idleId,
      new Date(t.clock.now().getTime() - 31 * 60_000),
    ]);
    const requestId = newRequestId();
    expect((await endOne(jar, idleId, requestId)).status).toBe(204);
    expect((await auditRows(requestId)).map((r) => r.action)).toEqual(["auth.session.revoked"]);
  });

  it.each([
    ["another staff member's session", "other"],
    ["an unknown id", "01a2c162-165d-744d-9dd2-e270453b4fba"],
    ["text that is not an id", "not-an-id"],
  ])("%s: 404, and nothing changes", async (_case, target) => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const theirs = await t.signIn(await t.createStaff(), newIp());
    const id = target === "other" ? sessionIdOf(theirs) : target;

    const requestId = newRequestId();
    const reply = await endOne(jar, id, requestId);
    expect(reply.status).toBe(404);
    expect(reply.body).toEqual({ error: { code: "not_found", message: SESSION_NOT_FOUND } });
    expect((await me(theirs)).status).toBe(200);
    expect(await auditRows(requestId)).toEqual([]);
  });

  it("needs the admin app's Origin, as every DELETE does", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const reply = await t.request("DELETE", `/auth/sessions/${sessionIdOf(jar)}`, {
      cookies: jar,
      origin: null,
    });
    expect(reply.status).toBe(403);
    expect((await me(jar)).status).toBe(200);
  });
});

describe("DELETE /auth/sessions?except=current", () => {
  it("ends every other session of yours, keeps the current one, and audits each", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const second = await signInAgain(staff);
    const third = await signInAgain(staff);
    const theirs = await t.signIn(await t.createStaff(), newIp());

    const requestId = newRequestId();
    const reply = await endOthers(jar, requestId);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ ended: 2 });

    expect((await me(jar)).status).toBe(200);
    expect((await me(second)).status).toBe(401);
    expect((await me(third)).status).toBe(401);
    expect((await me(theirs)).status).toBe(200);
    expect(await listedIds(jar)).toEqual([sessionIdOf(jar)]);

    const rows = await auditRows(requestId);
    expect(
      rows.map((r) => [r.action, r.platform_user_id, r.details.sessionId, r.details.reason]),
    ).toEqual([
      ["auth.session.revoked", staff.id, sessionIdOf(second), "by_self"],
      ["auth.session.revoked", staff.id, sessionIdOf(third), "by_self"],
    ]);
  });

  it("with no other session, ends nothing", async () => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const requestId = newRequestId();
    expect((await endOthers(jar, requestId)).body).toEqual({ ended: 0 });
    expect(await auditRows(requestId)).toEqual([]);
  });

  it.each([
    ["no except", "/auth/sessions"],
    ["except=all", "/auth/sessions?except=all"],
    ["an unknown parameter", "/auth/sessions?except=current&all=1"],
  ])("refuses %s with 422 invalid_input, and ends nothing", async (_case, path) => {
    const staff = await t.createStaff();
    const jar = await t.signIn(staff, newIp());
    const other = await signInAgain(staff);
    const reply = await t.request("DELETE", path, { cookies: jar });
    expect(reply.status).toBe(422);
    expect((reply.body.error as { code: string }).code).toBe("invalid_input");
    expect((await me(other)).status).toBe(200);
  });
});
