import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MFA_REQUIRED } from "../../src/modules/permissions/access-errors.js";
import { STEP_UP_MESSAGES } from "../../src/modules/auth/step-up.service.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";
import { SampleRoutesModule } from "./sample-routes.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `203.0.113.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `mfa-${(requestCounter += 1)}`;
const AGENT = "mfa-test-agent";

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp({ imports: [SampleRoutesModule] });
});

afterAll(async () => {
  await t?.close();
});

/** tenant.delete: owner only, marked MFA. */
const deleteTenant = (jar: Jar) => t.request("DELETE", "/sample/tenants/t-1", { cookies: jar });
/** tenant.view: not marked MFA. */
const viewTenants = (jar: Jar) => t.request("GET", "/sample/tenants", { cookies: jar });
const me = (jar: Jar) => t.request("GET", "/auth/me", { cookies: jar });

function confirm(jar: Jar, code: string, options: { ip?: string; requestId?: string } = {}) {
  return t.post(
    "/auth/mfa",
    { code },
    {
      cookies: jar,
      ip: options.ip,
      requestId: options.requestId,
      headers: { "user-agent": AGENT },
    },
  );
}

/** A code far outside the accepted window: always wrong. */
const wrongCode = (staff: TestStaff) => staff.code(10);

async function signedInOwner() {
  const staff = await t.createStaff({ role: "owner" });
  const jar = await t.signIn(staff, newIp());
  return { staff, jar, sessionId: (jar.platform_refresh as string).split(".")[0] as string };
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

async function userRow(id: string) {
  const { rows } = await t.client.query<{ failed_login_count: number; status: string }>(
    "SELECT failed_login_count, status::text FROM platform_user WHERE id = $1",
    [id],
  );
  return rows[0]!;
}

const WRONG_CODE_BODY = { error: { code: "wrong_code", message: STEP_UP_MESSAGES.wrongCode } };

describe("an action marked MFA", () => {
  it("is refused without a code, allowed after POST /auth/mfa, and refused again after 5 minutes", async () => {
    const { staff, jar, sessionId } = await signedInOwner();

    const before = await deleteTenant(jar);
    expect(before.status).toBe(403);
    expect(before.body).toEqual({ error: { code: "mfa_required", message: MFA_REQUIRED } });

    const requestId = newRequestId();
    const ip = newIp();
    const confirmed = await confirm(jar, staff.code(1), { ip, requestId });
    expect(confirmed.status).toBe(204);
    expect(await auditRows(requestId)).toEqual([
      {
        action: "auth.mfa.verified",
        platform_user_id: staff.id,
        details: { actor: "staff", sessionId, ip, userAgent: AGENT },
      },
    ]);

    expect((await deleteTenant(jar)).status).toBe(200);
    t.clock.advance({ minutes: 5 });
    expect((await deleteTenant(jar)).status).toBe(200);
    t.clock.advance({ seconds: 1 });
    const after = await deleteTenant(jar);
    expect(after.status).toBe(403);
    expect(after.body).toEqual({ error: { code: "mfa_required", message: MFA_REQUIRED } });
  });

  it("an action not marked MFA never asks for a code", async () => {
    const { jar } = await signedInOwner();
    expect((await viewTenants(jar)).status).toBe(200);
  });

  it("signing in does not count as a confirmed code", async () => {
    const { jar } = await signedInOwner();
    expect((await deleteTenant(jar)).status).toBe(403);
  });

  it("the confirmation belongs to one session, not to the user's other sessions", async () => {
    const { staff, jar } = await signedInOwner();
    expect((await confirm(jar, staff.code(1))).status).toBe(204);

    t.clock.advance({ seconds: 60 });
    const other = await t.signIn(staff, newIp());
    expect((await deleteTenant(other)).status).toBe(403);
    expect((await deleteTenant(jar)).status).toBe(200);
  });

  it("a code does not give a permission the role does not hold", async () => {
    const staff = await t.createStaff({ role: "operator" });
    const jar = await t.signIn(staff, newIp());
    expect((await confirm(jar, staff.code(1))).status).toBe(204);
    const reply = await deleteTenant(jar);
    expect(reply.status).toBe(403);
    expect((reply.body.error as Record<string, unknown>).code).toBe("forbidden");
  });
});

describe("GET /auth/me", () => {
  it("shows which permissions need MFA and until when the last code counts", async () => {
    const { staff, jar } = await signedInOwner();
    const first = await me(jar);
    expect(first.body.mfaVerifiedUntil).toBeNull();
    const permissions = first.body.permissions as { code: string; requiresMfa: boolean }[];
    expect(permissions).toHaveLength(50);
    expect(permissions.find((p) => p.code === "tenant.delete")).toEqual({
      code: "tenant.delete",
      requiresMfa: true,
    });
    expect(permissions.find((p) => p.code === "tenant.view")).toEqual({
      code: "tenant.view",
      requiresMfa: false,
    });
    expect(permissions.filter((p) => p.requiresMfa)).toHaveLength(20);

    const confirmedAt = t.clock.now();
    expect((await confirm(jar, staff.code(1))).status).toBe(204);
    const until = new Date(confirmedAt.getTime() + 5 * 60_000).toISOString();
    expect((await me(jar)).body.mfaVerifiedUntil).toBe(until);

    t.clock.advance({ minutes: 5, seconds: 1 });
    expect((await me(jar)).body.mfaVerifiedUntil).toBeNull();
  });
});

describe("POST /auth/mfa", () => {
  it("refuses a code used once already, and audits it as auth.mfa.failed", async () => {
    const { staff, jar } = await signedInOwner();
    expect((await confirm(jar, staff.code(1))).status).toBe(204);

    const requestId = newRequestId();
    const ip = newIp();
    const replay = await confirm(jar, staff.code(1), { ip, requestId });
    expect(replay.status).toBe(400);
    expect(replay.body).toEqual(WRONG_CODE_BODY);
    expect(await auditRows(requestId)).toEqual([
      {
        action: "auth.mfa.failed",
        platform_user_id: staff.id,
        details: { actor: "staff", reason: "wrong_code", purpose: "step_up", ip, userAgent: AGENT },
      },
    ]);
  });

  it("refuses the code that was used to sign in", async () => {
    const { staff, jar } = await signedInOwner();
    expect((await confirm(jar, staff.code())).status).toBe(400);
  });

  it("wrong codes count toward the lock; the 5th locks the account and ends the session", async () => {
    const { staff, jar, sessionId } = await signedInOwner();
    for (let i = 1; i <= 4; i += 1) {
      expect((await confirm(jar, wrongCode(staff))).status).toBe(400);
    }
    expect(await userRow(staff.id)).toEqual({ failed_login_count: 4, status: "active" });

    const requestId = newRequestId();
    expect((await confirm(jar, wrongCode(staff), { requestId })).status).toBe(400);
    expect(await userRow(staff.id)).toEqual({ failed_login_count: 5, status: "locked" });
    expect((await auditRows(requestId)).map((row) => row.action)).toEqual([
      "auth.mfa.failed",
      "auth.locked",
      "auth.session.revoked",
    ]);
    expect((await auditRows(requestId))[2]!.details).toMatchObject({ sessionId, reason: "locked" });

    expect((await me(jar)).status).toBe(401);
  });

  it("a correct code does not reset the failed-attempt count", async () => {
    const { staff, jar } = await signedInOwner();
    await confirm(jar, wrongCode(staff));
    await confirm(jar, wrongCode(staff));
    expect((await confirm(jar, staff.code(1))).status).toBe(204);
    expect((await userRow(staff.id)).failed_login_count).toBe(2);
  });

  it("shares the per-IP limit with sign-in: 20 failures, then 429 even for a correct code", async () => {
    const { staff, jar } = await signedInOwner();
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      const failed = await t.post(
        "/auth/sign-in",
        { username: "nobody.here", password: "made-up-password" },
        { ip },
      );
      expect(failed.status).toBe(401);
    }
    const reply = await confirm(jar, staff.code(1), { ip });
    expect(reply.status).toBe(429);
    expect(reply.body).toEqual({
      error: { code: "too_many_attempts", message: STEP_UP_MESSAGES.tooManyAttempts },
    });
    expect((await deleteTenant(jar)).status).toBe(403);
  });

  it("needs a signed-in session", async () => {
    const reply = await t.post("/auth/mfa", { code: "123456" });
    expect(reply.status).toBe(401);
  });

  it("never stores the code", async () => {
    const { staff, jar } = await signedInOwner();
    const good = staff.code(1);
    const bad = wrongCode(staff);
    const failedId = newRequestId();
    const verifiedId = newRequestId();
    await confirm(jar, bad, { requestId: failedId });
    await confirm(jar, good, { requestId: verifiedId });
    const text = JSON.stringify([...(await auditRows(failedId)), ...(await auditRows(verifiedId))]);
    expect(text).toContain("auth.mfa.failed");
    expect(text).toContain("auth.mfa.verified");
    expect(text).not.toContain(good);
    expect(text).not.toContain(bad);
  });
});
