import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STAFF_MESSAGES } from "../../src/modules/staff/staff.service.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.40.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `staff-admin-${(requestCounter += 1)}`;
let personCounter = 0;

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

/** A full sign-in. Each 2FA code works once, so the clock moves 30 s first. */
async function signIn(staff: TestStaff): Promise<Jar> {
  t.clock.advance({ seconds: 30 });
  return t.signIn(staff, newIp());
}

/** Signs in and confirms a 2FA code, so actions marked MFA are allowed for 5 minutes. */
async function signedInWithMfa(staff: TestStaff): Promise<Jar> {
  const jar = await signIn(staff);
  t.clock.advance({ seconds: 30 });
  const confirmed = await t.post("/auth/mfa", { code: staff.code() }, { cookies: jar });
  if (confirmed.status !== 204) throw new Error(`MFA confirm failed with ${confirmed.status}`);
  return jar;
}

async function ownerJar(): Promise<{ owner: TestStaff; jar: Jar }> {
  const owner = await t.createStaff({ role: "owner" });
  return { owner, jar: await signedInWithMfa(owner) };
}

function newPerson(role = "operator") {
  personCounter += 1;
  return {
    username: `admin.case.${personCounter}`,
    name: `Admin Case ${personCounter}`,
    email: `admin.case.${personCounter}@example.com`,
    role,
  };
}

const opts = (jar: Jar, requestId?: string) => ({ cookies: jar, requestId });
const patch = (jar: Jar, id: string, body: unknown, requestId?: string) =>
  t.request("PATCH", `/staff/${id}`, { ...opts(jar, requestId), body });
const putRole = (jar: Jar, id: string, role: string, requestId?: string) =>
  t.request("PUT", `/staff/${id}/role`, { ...opts(jar, requestId), body: { role } });
const action = (jar: Jar, id: string, name: string, requestId?: string) =>
  t.post(`/staff/${id}/${name}`, undefined, opts(jar, requestId));
const me = (jar: Jar) => t.request("GET", "/auth/me", { cookies: jar });
const tokenOf = (link: unknown) => (link as string).split("/setup/")[1] as string;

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

async function inAuditLog(text: string): Promise<boolean> {
  const { rows } = await t.client.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM platform_audit_event WHERE details::text LIKE '%' || $1 || '%'",
    [text],
  );
  return rows[0]?.n !== "0";
}

async function userRow(id: string) {
  const { rows } = await t.client.query<{
    status: string;
    role: string;
    email: string;
    name: string;
    failed_login_count: number;
    locked_until: Date | null;
    password_hash: string | null;
    totp_secret_enc: string | null;
  }>(
    "SELECT u.status, r.code AS role, u.email, u.name, u.failed_login_count, u.locked_until, u.password_hash, u.totp_secret_enc FROM platform_user u JOIN platform_role r ON r.id = u.role_id WHERE u.id = $1",
    [id],
  );
  return rows[0]!;
}

async function lock(id: string): Promise<void> {
  await t.client.query(
    "UPDATE platform_user SET status = 'locked', failed_login_count = 5, locked_until = $2 WHERE id = $1",
    [id, new Date(t.clock.now().getTime() + 15 * 60_000)],
  );
}

/** For one test only: give a role some permission codes; returns a function that takes them back. */
async function grant(role: string, codes: string[]): Promise<() => Promise<void>> {
  await t.client.query(
    `INSERT INTO platform_role_permission (role_id, permission_id)
     SELECT r.id, p.id FROM platform_role r, platform_permission p
     WHERE r.code = $1 AND p.code = ANY($2::text[])`,
    [role, codes],
  );
  return async () => {
    await t.client.query(
      `DELETE FROM platform_role_permission
       WHERE role_id = (SELECT id FROM platform_role WHERE code = $1)
       AND permission_id IN (SELECT id FROM platform_permission WHERE code = ANY($2::text[]))`,
      [role, codes],
    );
  };
}

const UNKNOWN = "00000000-0000-7000-8000-000000000000";

describe("PATCH /staff/{id}", () => {
  it("changes the name and audits before and after", async () => {
    const { owner, jar } = await ownerJar();
    const person = await t.createStaff();
    const requestId = newRequestId();
    const reply = await patch(jar, person.id, { name: "New Name" }, requestId);

    expect(reply.status).toBe(200);
    expect(reply.body.link).toBeNull();
    expect(reply.body.staff).toMatchObject({ id: person.id, name: "New Name" });
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.updated"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({
      userId: person.id,
      changes: { name: { from: person.name, to: "New Name" } },
    });
  });

  it("changes nothing and audits nothing when the values are the same", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff();
    const requestId = newRequestId();
    const reply = await patch(jar, person.id, { name: person.name }, requestId);
    expect(reply.status).toBe(200);
    expect(await auditRows(requestId)).toEqual([]);
  });

  it("refuses an email another staff member has: 409 email_taken", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff();
    const other = await t.createStaff();
    const reply = await patch(jar, person.id, { email: `${other.username}@EXAMPLE.com` });
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({
      error: { code: "email_taken", message: STAFF_MESSAGES.email_taken },
    });
  });

  it("for someone still invited, a new email ends the old link and shows a new one once", async () => {
    const { jar } = await ownerJar();
    const invited = await t.post("/staff/invites", newPerson(), { cookies: jar });
    const userId = invited.body.userId as string;
    const oldToken = tokenOf(invited.body.link);

    const requestId = newRequestId();
    const reply = await patch(jar, userId, { email: "moved.address@example.com" }, requestId);
    expect(reply.status).toBe(200);
    expect(reply.body.link).toEqual(expect.stringContaining("/setup/"));
    const newToken = tokenOf(reply.body.link);
    expect((reply.body.staff as Record<string, unknown>).email).toBe("moved.address@example.com");

    expect((await t.request("GET", `/auth/setup/${oldToken}`)).status).toBe(404);
    expect((await t.request("GET", `/auth/setup/${newToken}`)).status).toBe(200);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.updated"]);
    expect(audit[0]?.details).toMatchObject({
      userId,
      revokedInvites: 1,
      changes: { email: { to: "moved.address@example.com" } },
    });
    expect(typeof audit[0]?.details.inviteId).toBe("string");
    expect(await inAuditLog(newToken)).toBe(false);
  });

  it("the same address in another letter case needs no new link", async () => {
    const { jar } = await ownerJar();
    const person = newPerson();
    const invited = await t.post("/staff/invites", person, { cookies: jar });
    const reply = await patch(jar, invited.body.userId as string, {
      email: person.email.toUpperCase(),
    });
    expect(reply.status).toBe(200);
    expect(reply.body.link).toBeNull();
    expect((await t.request("GET", `/auth/setup/${tokenOf(invited.body.link)}`)).status).toBe(200);
  });

  it("answers 422 when there is nothing to change, 404 for an unknown id", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff();
    const empty = await patch(jar, person.id, { username: "not.here" });
    expect(empty.status).toBe(422);
    expect(empty.body.error).toMatchObject({ code: "invalid_input" });
    expect((await patch(jar, UNKNOWN, { name: "X" })).status).toBe(404);
    expect((await patch(jar, "not-an-id", { name: "X" })).status).toBe(404);
  });
});

describe("PUT /staff/{id}/role", () => {
  it("moves a person to another role, from their next request", async () => {
    const { owner, jar } = await ownerJar();
    const person = await t.createStaff({ role: "operator" });
    const personJar = await signIn(person);

    const requestId = newRequestId();
    const reply = await putRole(jar, person.id, "billing", requestId);
    expect(reply.status).toBe(204);
    expect((await me(personJar)).body).toMatchObject({ role: "billing" });

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.role_changed"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({ userId: person.id, from: "operator", to: "billing" });
  });

  it("the same role again: 204, nothing audited", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff({ role: "support" });
    const requestId = newRequestId();
    expect((await putRole(jar, person.id, "support", requestId)).status).toBe(204);
    expect(await auditRows(requestId)).toEqual([]);
  });

  it("nobody changes their own role", async () => {
    const { owner, jar } = await ownerJar();
    const reply = await putRole(jar, owner.id, "support");
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({ error: { code: "own_role", message: STAFF_MESSAGES.own_role } });
  });

  it("keeps an open invite's role in step", async () => {
    const { jar } = await ownerJar();
    const person = newPerson("operator");
    const invited = await t.post("/staff/invites", person, { cookies: jar });
    expect((await putRole(jar, invited.body.userId as string, "billing")).status).toBe(204);
    const { rows } = await t.client.query(
      "SELECT r.code FROM platform_invite i JOIN platform_role r ON r.id = i.role_id WHERE i.email = $1 AND i.revoked_at IS NULL",
      [person.email],
    );
    expect(rows).toEqual([{ code: "billing" }]);
  });

  it("needs a fresh 2FA code; 404 for an unknown id; 422 for an unknown role", async () => {
    const owner = await t.createStaff({ role: "owner" });
    const plain = await signIn(owner);
    const person = await t.createStaff();
    const reply = await putRole(plain, person.id, "billing");
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: { code: "mfa_required" } });

    const { jar } = await ownerJar();
    expect((await putRole(jar, UNKNOWN, "billing")).status).toBe(404);
    expect((await putRole(jar, person.id, "boss")).status).toBe(422);
  });
});

describe("POST /staff/{id}/disable", () => {
  it("ends every session and the sign-in step token at once", async () => {
    const { owner, jar } = await ownerJar();
    const person = await t.createStaff();
    const first = await signIn(person);
    const second = await signIn(person);
    // Halfway through a sign-in: the password step passed, the code step not yet.
    t.clock.advance({ seconds: 30 });
    const ip = newIp();
    const step = await t.post(
      "/auth/sign-in",
      { username: person.username, password: person.password },
      { ip },
    );

    const requestId = newRequestId();
    expect((await action(jar, person.id, "disable", requestId)).status).toBe(204);

    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(401);
    const code = await t.post(
      "/auth/sign-in/code",
      { mfaToken: step.body.mfaToken, code: person.code() },
      { ip },
    );
    expect(code.status).toBe(401);
    expect((await userRow(person.id)).status).toBe("disabled");

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual([
      "auth.session.revoked",
      "auth.session.revoked",
      "staff.disabled",
    ]);
    for (const row of audit) expect(row.platform_user_id).toBe(owner.id);
    expect(audit.slice(0, 2).map((row) => row.details.reason)).toEqual(["disabled", "disabled"]);
    expect(audit[2]?.details).toMatchObject({
      userId: person.id,
      fromStatus: "active",
      revokedSessions: 2,
      revokedInvites: 0,
    });
  });

  it("for someone still invited, ends the link and clears a half-finished setup", async () => {
    const { jar } = await ownerJar();
    const invited = await t.post("/staff/invites", newPerson(), { cookies: jar });
    const token = tokenOf(invited.body.link);
    await t.post(`/auth/setup/${token}/password`, { password: "made-up-half-way" });
    const userId = invited.body.userId as string;

    expect((await action(jar, userId, "disable")).status).toBe(204);
    expect((await t.request("GET", `/auth/setup/${token}`)).status).toBe(404);
    expect(await userRow(userId)).toMatchObject({
      status: "disabled",
      password_hash: null,
      totp_secret_enc: null,
    });
  });

  it("nobody disables themselves; disabling twice changes nothing", async () => {
    const { owner, jar } = await ownerJar();
    const self = await action(jar, owner.id, "disable");
    expect(self.status).toBe(409);
    expect(self.body).toEqual({
      error: { code: "own_account", message: STAFF_MESSAGES.own_account },
    });

    const person = await t.createStaff({ status: "disabled" });
    const requestId = newRequestId();
    expect((await action(jar, person.id, "disable", requestId)).status).toBe(204);
    expect(await auditRows(requestId)).toEqual([]);
    expect((await action(jar, UNKNOWN, "disable")).status).toBe(404);
  });
});

describe("POST /staff/{id}/enable", () => {
  it("brings back someone who had finished setup as active, without their old sessions", async () => {
    const { owner, jar } = await ownerJar();
    const person = await t.createStaff();
    const oldSession = await signIn(person);
    await action(jar, person.id, "disable");
    await t.client.query("UPDATE platform_user SET failed_login_count = 3 WHERE id = $1", [
      person.id,
    ]);

    const requestId = newRequestId();
    expect((await action(jar, person.id, "enable", requestId)).status).toBe(204);
    expect(await userRow(person.id)).toMatchObject({
      status: "active",
      failed_login_count: 0,
      locked_until: null,
    });
    expect((await me(oldSession)).status).toBe(401);
    expect((await me(await signIn(person))).status).toBe(200);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.enabled"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({ userId: person.id, toStatus: "active" });
  });

  it("brings back someone who never finished setup as invited; a new link then works", async () => {
    const { jar } = await ownerJar();
    const invited = await t.post("/staff/invites", newPerson(), { cookies: jar });
    const userId = invited.body.userId as string;
    await action(jar, userId, "disable");

    expect((await action(jar, userId, "enable")).status).toBe(204);
    expect((await userRow(userId)).status).toBe("invited");
    const renewed = await t.post(`/staff/${userId}/invite`, undefined, { cookies: jar });
    expect(renewed.status).toBe(200);
    expect((await t.request("GET", `/auth/setup/${tokenOf(renewed.body.link)}`)).status).toBe(200);
  });

  it("someone not disabled: 204, nothing changes or is audited", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff();
    await lock(person.id);
    const requestId = newRequestId();
    expect((await action(jar, person.id, "enable", requestId)).status).toBe(204);
    expect((await userRow(person.id)).status).toBe("locked");
    expect(await auditRows(requestId)).toEqual([]);
  });
});

describe("POST /staff/{id}/unlock", () => {
  it("lifts the lock now and clears the failure count", async () => {
    const { owner, jar } = await ownerJar();
    const person = await t.createStaff();
    await lock(person.id);

    const requestId = newRequestId();
    expect((await action(jar, person.id, "unlock", requestId)).status).toBe(204);
    expect(await userRow(person.id)).toMatchObject({
      status: "active",
      failed_login_count: 0,
      locked_until: null,
    });
    expect((await me(await signIn(person))).status).toBe(200);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.unlocked"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({ userId: person.id });
  });

  it("someone not locked: 204, nothing changes or is audited", async () => {
    const { jar } = await ownerJar();
    const person = await t.createStaff({ failedLoginCount: 2 });
    const requestId = newRequestId();
    expect((await action(jar, person.id, "unlock", requestId)).status).toBe(204);
    expect((await userRow(person.id)).failed_login_count).toBe(2);
    expect(await auditRows(requestId)).toEqual([]);
  });
});

describe("who may do what", () => {
  it("an operator may do none of these", async () => {
    const operator = await t.createStaff({ role: "operator" });
    const jar = await signedInWithMfa(operator);
    const person = await t.createStaff();
    expect((await patch(jar, person.id, { name: "X" })).status).toBe(403);
    expect((await putRole(jar, person.id, "billing")).status).toBe(403);
    for (const name of ["disable", "enable", "unlock"]) {
      const reply = await action(jar, person.id, name);
      expect(reply.status).toBe(403);
      expect(reply.body).toMatchObject({ error: { code: "forbidden" } });
    }
  });

  it("a role change never gives a permission the person making it doesn't hold", async () => {
    const takeBack = await grant("operator", ["platform_user.role.change"]);
    try {
      const operator = await t.createStaff({ role: "operator" });
      const jar = await signedInWithMfa(operator);
      const person = await t.createStaff({ role: "support" });

      const above = await putRole(jar, person.id, "owner");
      expect(above.status).toBe(409);
      expect(above.body).toEqual({
        error: { code: "permission_ceiling", message: STAFF_MESSAGES.permission_ceiling },
      });
      expect((await userRow(person.id)).role).toBe("support");
    } finally {
      await takeBack();
    }
  });
});

// Last: these tests change which owners exist.
describe("the last active owner", () => {
  it("can't be disabled or moved to another role; a locked owner counts, invited and disabled ones don't", async () => {
    const takeBack = await grant("operator", [
      "platform_user.disable",
      "platform_user.role.change",
    ]);
    try {
      // Only one owner in charge from here on.
      await t.client.query(
        "UPDATE platform_user SET status = 'disabled' WHERE role_id = (SELECT id FROM platform_role WHERE code = 'owner')",
      );
      const last = await t.createStaff({ role: "owner" });
      await t.createStaff({ role: "owner", status: "invited" });
      await t.createStaff({ role: "owner", status: "disabled" });
      const operator = await t.createStaff({ role: "operator" });
      const jar = await signedInWithMfa(operator);

      const disable = await action(jar, last.id, "disable");
      expect(disable.status).toBe(409);
      expect(disable.body).toEqual({
        error: { code: "last_owner", message: STAFF_MESSAGES.last_owner },
      });
      const move = await putRole(jar, last.id, "support");
      expect(move.body).toMatchObject({ error: { code: "last_owner" } });

      // Locked owners are still in charge (their lock ends after 15 minutes).
      await lock(last.id);
      expect((await action(jar, last.id, "disable")).body).toMatchObject({
        error: { code: "last_owner" },
      });

      // With a second owner in charge (here: locked), the first may go.
      const second = await t.createStaff({ role: "owner" });
      await lock(second.id);
      expect((await action(jar, last.id, "disable")).status).toBe(204);
      expect((await putRole(jar, second.id, "support")).body).toMatchObject({
        error: { code: "last_owner" },
      });
    } finally {
      await takeBack();
    }
  });
});
