import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { totpCode, totpStep } from "../../src/modules/auth/totp.js";
import { STAFF_MESSAGES } from "../../src/modules/staff/staff.service.js";
import { ADMIN_ORIGIN, type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.30.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `staff-invites-${(requestCounter += 1)}`;
let personCounter = 0;

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The secret bytes in an otpauth:// address (base32 has no padding here). */
function secretOf(uri: string): Buffer {
  const text = new URL(uri).searchParams.get("secret") ?? "";
  let bits = "";
  for (const char of text) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)));
}

/** A made-up person to invite. */
function newPerson(role = "operator") {
  personCounter += 1;
  return {
    username: `invitee.${personCounter}`,
    name: `Invitee ${personCounter}`,
    email: `invitee.${personCounter}@example.com`,
    role,
  };
}

/** Signs in and confirms a 2FA code, so actions marked MFA are allowed for 5 minutes. */
async function signedInWithMfa(staff: TestStaff): Promise<Jar> {
  t.clock.advance({ seconds: 30 });
  const jar = await t.signIn(staff, newIp());
  t.clock.advance({ seconds: 30 });
  const confirmed = await t.post("/auth/mfa", { code: staff.code() }, { cookies: jar });
  if (confirmed.status !== 204) throw new Error(`MFA confirm failed with ${confirmed.status}`);
  return jar;
}

async function ownerJar(): Promise<{ owner: TestStaff; jar: Jar }> {
  const owner = await t.createStaff({ role: "owner" });
  return { owner, jar: await signedInWithMfa(owner) };
}

const invite = (jar: Jar, body: unknown, requestId?: string) =>
  t.post("/staff/invites", body, { cookies: jar, requestId });
const renew = (jar: Jar, id: string, requestId?: string) =>
  t.post(`/staff/${id}/invite`, undefined, { cookies: jar, requestId });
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

/** True when the text appears anywhere in the audit log. */
async function inAuditLog(text: string): Promise<boolean> {
  const { rows } = await t.client.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM platform_audit_event WHERE details::text LIKE '%' || $1 || '%'",
    [text],
  );
  return rows[0]?.n !== "0";
}

/** Finishes setup with the link: password, then the first code. Returns the 2FA secret. */
async function finishSetup(token: string, password: string): Promise<Buffer> {
  const step1 = await t.post(`/auth/setup/${token}/password`, { password });
  expect(step1.status).toBe(200);
  const secret = secretOf(step1.body.otpauthUri as string);
  const step2 = await t.post(`/auth/setup/${token}/totp`, {
    code: totpCode(secret, totpStep(t.clock.now())),
  });
  expect(step2.status).toBe(204);
  return secret;
}

describe("POST /staff/invites", () => {
  it("creates the person as invited and returns the setup link once", async () => {
    const { owner, jar } = await ownerJar();
    const person = newPerson();
    const requestId = newRequestId();
    const reply = await invite(jar, person, requestId);

    expect(reply.status).toBe(201);
    expect(Object.keys(reply.body).sort()).toEqual(["expiresAt", "link", "renewed", "userId"]);
    expect(reply.body.renewed).toBe(false);
    expect(reply.body.link).toMatch(new RegExp(`^${ADMIN_ORIGIN}/setup/[A-Za-z0-9_-]+$`));
    expect(Date.parse(reply.body.expiresAt as string) - t.clock.now().getTime()).toBe(
      24 * 60 * 60_000,
    );

    const { rows } = await t.client.query(
      "SELECT u.username, u.name, u.email, u.status, r.code AS role, u.password_hash, i.invited_by::text FROM platform_user u JOIN platform_role r ON r.id = u.role_id JOIN platform_invite i ON i.email = u.email WHERE u.id = $1",
      [reply.body.userId],
    );
    expect(rows).toEqual([
      {
        username: person.username,
        name: person.name,
        email: person.email,
        status: "invited",
        role: "operator",
        password_hash: null,
        invited_by: owner.id,
      },
    ]);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.invited"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({
      actor: "staff",
      userId: reply.body.userId,
      email: person.email,
      username: person.username,
      role: "operator",
    });
    expect(typeof audit[0]?.details.inviteId).toBe("string");
    expect(await inAuditLog(tokenOf(reply.body.link))).toBe(false);
  });

  it("the link opens setup, and the new person can then sign in", async () => {
    const { jar } = await ownerJar();
    const person = newPerson("support");
    const reply = await invite(jar, person);
    const token = tokenOf(reply.body.link);

    const info = await t.request("GET", `/auth/setup/${token}`);
    expect(info.status).toBe(200);
    expect(info.body).toEqual({ username: person.username, name: person.name, step: "password" });

    const password = "made-up-new-password";
    const secret = await finishSetup(token, password);

    t.clock.advance({ seconds: 30 });
    const ip = newIp();
    const first = await t.post("/auth/sign-in", { username: person.username, password }, { ip });
    const done = await t.post(
      "/auth/sign-in/code",
      { mfaToken: first.body.mfaToken, code: totpCode(secret, totpStep(t.clock.now())) },
      { ip },
    );
    expect(done.status).toBe(200);
    expect(done.body.user).toMatchObject({ name: person.name, role: "support" });
  });

  it("re-inviting someone still invited replaces username, name and role and ends the old link", async () => {
    const { owner, jar } = await ownerJar();
    const person = newPerson();
    const first = await invite(jar, person);
    const oldToken = tokenOf(first.body.link);
    // Half-finished setup: the renewal clears it.
    expect(
      (await t.post(`/auth/setup/${oldToken}/password`, { password: "made-up-half-way" })).status,
    ).toBe(200);

    personCounter += 1;
    const changed = {
      username: `renamed.${personCounter}`,
      name: `Renamed ${personCounter}`,
      email: person.email.toUpperCase(),
      role: "billing",
    };
    const requestId = newRequestId();
    const second = await invite(jar, changed, requestId);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ userId: first.body.userId, renewed: true });

    expect((await t.request("GET", `/auth/setup/${oldToken}`)).status).toBe(404);
    const info = await t.request("GET", `/auth/setup/${tokenOf(second.body.link)}`);
    expect(info.body).toEqual({ username: changed.username, name: changed.name, step: "password" });

    const { rows } = await t.client.query(
      "SELECT u.email, u.password_hash, u.totp_secret_enc, r.code AS role FROM platform_user u JOIN platform_role r ON r.id = u.role_id WHERE u.id = $1",
      [first.body.userId],
    );
    expect(rows).toEqual([
      { email: person.email, password_hash: null, totp_secret_enc: null, role: "billing" },
    ]);
    const invites = await t.client.query(
      "SELECT count(*)::int AS open FROM platform_invite WHERE email = $1 AND revoked_at IS NULL AND accepted_at IS NULL",
      [person.email],
    );
    expect(invites.rows).toEqual([{ open: 1 }]);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.invite_renewed"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({
      userId: first.body.userId,
      email: person.email,
      role: "billing",
      revokedInvites: 1,
      changes: {
        username: { from: person.username, to: changed.username },
        name: { from: person.name, to: changed.name },
        role: { from: "operator", to: "billing" },
      },
    });
    expect(await inAuditLog(tokenOf(second.body.link))).toBe(false);
  });

  it("refuses an email someone no longer invited has, in any letter case", async () => {
    const { jar } = await ownerJar();
    const active = await t.createStaff();
    const reply = await invite(jar, {
      ...newPerson(),
      email: `${active.username}@EXAMPLE.com`,
    });
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({
      error: { code: "email_taken", message: STAFF_MESSAGES.email_taken },
    });
  });

  it("refuses a username someone else has, in any letter case", async () => {
    const { jar } = await ownerJar();
    const active = await t.createStaff();
    const reply = await invite(jar, { ...newPerson(), username: active.username.toUpperCase() });
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({
      error: { code: "username_taken", message: STAFF_MESSAGES.username_taken },
    });

    // Re-inviting someone still invited with another person's username is refused too.
    const person = newPerson();
    await invite(jar, person);
    const taken = await invite(jar, { ...person, username: active.username });
    expect(taken.body).toMatchObject({ error: { code: "username_taken" } });
  });

  it("reports the email first when both are taken", async () => {
    const { jar } = await ownerJar();
    const active = await t.createStaff();
    const reply = await invite(jar, {
      ...newPerson(),
      username: active.username,
      email: `${active.username}@example.com`,
    });
    expect(reply.body).toMatchObject({ error: { code: "email_taken" } });
  });

  it("checks the fields with the create-owner rules: 422 invalid_input", async () => {
    const { jar } = await ownerJar();
    const reply = await invite(jar, { username: "x", name: "", email: "nope", role: "boss" });
    expect(reply.status).toBe(422);
    expect(reply.body.error).toMatchObject({ code: "invalid_input" });
    const problems = (reply.body.error as { details: { problems: { path: string }[] } }).details
      .problems;
    expect(problems.map((p) => p.path).sort()).toEqual(["email", "name", "role", "username"]);
  });

  it("needs a fresh 2FA code", async () => {
    const owner = await t.createStaff({ role: "owner" });
    const jar = await t.signIn(owner, newIp());
    const reply = await invite(jar, newPerson());
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: { code: "mfa_required" } });
  });
});

describe("POST /staff/{id}/invite", () => {
  it("gives someone still invited a new link and ends the old one", async () => {
    const { owner, jar } = await ownerJar();
    const first = await invite(jar, newPerson());
    const requestId = newRequestId();
    const reply = await renew(jar, first.body.userId as string, requestId);

    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ userId: first.body.userId, renewed: true });
    expect((await t.request("GET", `/auth/setup/${tokenOf(first.body.link)}`)).status).toBe(404);
    expect((await t.request("GET", `/auth/setup/${tokenOf(reply.body.link)}`)).status).toBe(200);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["staff.invite_renewed"]);
    expect(audit[0]?.platform_user_id).toBe(owner.id);
    expect(audit[0]?.details).toMatchObject({ revokedInvites: 1, changes: {} });
    expect(await inAuditLog(tokenOf(reply.body.link))).toBe(false);
  });

  it("refuses someone who is not invited: 409 not_invited", async () => {
    const { jar } = await ownerJar();
    for (const status of ["active", "locked", "disabled"] as const) {
      const person = await t.createStaff({ status });
      const reply = await renew(jar, person.id);
      expect(reply.status).toBe(409);
      expect(reply.body).toEqual({
        error: { code: "not_invited", message: STAFF_MESSAGES.not_invited },
      });
    }
  });

  it("answers 404 for an unknown id or one that is not an id at all", async () => {
    const { jar } = await ownerJar();
    for (const id of ["00000000-0000-7000-8000-000000000000", "not-an-id"]) {
      const reply = await renew(jar, id);
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual({
        error: { code: "not_found", message: STAFF_MESSAGES.notFound },
      });
    }
  });
});

describe("GET /staff and GET /staff/{id}", () => {
  it("lists everyone, including invited and disabled people", async () => {
    const { owner, jar } = await ownerJar();
    const disabled = await t.createStaff({ status: "disabled" });
    const invited = await invite(jar, newPerson());

    const reply = await t.request("GET", "/staff", { cookies: jar });
    expect(reply.status).toBe(200);
    const staff = reply.body.staff as Record<string, unknown>[];
    const ids = staff.map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining([owner.id, disabled.id, invited.body.userId]));
    expect(Object.keys(staff[0]!).sort()).toEqual(
      ["createdAt", "email", "id", "lastLoginAt", "name", "role", "status", "username"].sort(),
    );
    expect(staff.find((s) => s.id === disabled.id)?.status).toBe("disabled");
  });

  it("shows one person, with the open link's end but never the link", async () => {
    const { jar } = await ownerJar();
    const person = newPerson();
    const invited = await invite(jar, person);

    const reply = await t.request("GET", `/staff/${invited.body.userId}`, { cookies: jar });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      id: invited.body.userId,
      username: person.username,
      name: person.name,
      email: person.email,
      role: "operator",
      status: "invited",
      lastLoginAt: null,
      createdAt: t.clock.now().toISOString(),
      lockedUntil: null,
      passkeyCount: 0,
      openInvite: { expiresAt: invited.body.expiresAt },
    });
    expect(reply.text).not.toContain(tokenOf(invited.body.link));

    const active = await t.createStaff();
    const other = await t.request("GET", `/staff/${active.id}`, { cookies: jar });
    expect(other.body.openInvite).toBeNull();
  });

  it("answers 404 for an unknown id", async () => {
    const { jar } = await ownerJar();
    const reply = await t.request("GET", "/staff/00000000-0000-7000-8000-000000000000", {
      cookies: jar,
    });
    expect(reply.status).toBe(404);
    expect((await t.request("GET", "/staff/not-an-id", { cookies: jar })).status).toBe(404);
  });
});

describe("who may do what", () => {
  it("an operator may view staff but not invite; support may do neither", async () => {
    const operator = await t.createStaff({ role: "operator" });
    const operatorJar = await signedInWithMfa(operator);
    expect((await t.request("GET", "/staff", { cookies: operatorJar })).status).toBe(200);
    const refused = await invite(operatorJar, newPerson());
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: "forbidden" } });

    const support = await t.createStaff({ role: "support" });
    const supportJar = await signedInWithMfa(support);
    expect((await t.request("GET", "/staff", { cookies: supportJar })).status).toBe(403);
    expect((await invite(supportJar, newPerson())).status).toBe(403);
  });

  it("nobody can invite someone into a role with permissions they don't hold", async () => {
    // For this test only, operators may invite.
    const grant = `INSERT INTO platform_role_permission (role_id, permission_id)
      SELECT r.id, p.id FROM platform_role r, platform_permission p
      WHERE r.code = 'operator' AND p.code = 'platform_user.create'`;
    const revoke = `DELETE FROM platform_role_permission WHERE
      role_id = (SELECT id FROM platform_role WHERE code = 'operator') AND
      permission_id = (SELECT id FROM platform_permission WHERE code = 'platform_user.create')`;
    await t.client.query(grant);
    try {
      const operator = await t.createStaff({ role: "operator" });
      const jar = await signedInWithMfa(operator);

      const above = await invite(jar, newPerson("owner"));
      expect(above.status).toBe(409);
      expect(above.body).toEqual({
        error: { code: "permission_ceiling", message: STAFF_MESSAGES.permission_ceiling },
      });

      const within = await invite(jar, newPerson("support"));
      expect(within.status).toBe(201);

      // Re-inviting someone still invited into a higher role is refused the same way.
      const person = newPerson("support");
      await invite(jar, person);
      const raised = await invite(jar, { ...person, role: "owner" });
      expect(raised.body).toMatchObject({ error: { code: "permission_ceiling" } });

      // And so is renewing the link of someone invited into a higher role.
      const { jar: ownerSession } = await ownerJar();
      const ownerInvite = await invite(ownerSession, newPerson("owner"));
      const renewed = await renew(jar, ownerInvite.body.userId as string);
      expect(renewed.body).toMatchObject({ error: { code: "permission_ceiling" } });
    } finally {
      await t.client.query(revoke);
    }
  });
});
