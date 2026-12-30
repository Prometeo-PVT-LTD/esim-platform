import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_MESSAGES } from "../../src/modules/auth/account.service.js";
import { totpCode, totpStep } from "../../src/modules/auth/totp.js";
import { SoftwareAuthenticator } from "../software-authenticator.js";
import { ADMIN_ORIGIN, type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.70.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `account-${(requestCounter += 1)}`;

type Jar = Record<string, string>;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

async function signIn(staff: TestStaff): Promise<Jar> {
  t.clock.advance({ seconds: 30 });
  return t.signIn(staff, newIp());
}

async function confirmMfa(staff: TestStaff, jar: Jar, code = () => staff.code()): Promise<void> {
  t.clock.advance({ seconds: 30 });
  const reply = await t.post("/auth/mfa", { code: code() }, { cookies: jar });
  if (reply.status !== 204) throw new Error(`MFA confirm failed with ${reply.status}`);
}

async function ready() {
  const staff = await t.createStaff({ role: "support" });
  const jar = await signIn(staff);
  await confirmMfa(staff, jar);
  return { staff, jar };
}

interface CallOptions {
  readonly ip?: string;
  readonly requestId?: string;
}

const changePassword = (
  jar: Jar,
  currentPassword: string,
  newPassword: string,
  options: CallOptions = {},
) =>
  t.post(
    "/auth/password",
    { currentPassword, newPassword },
    { cookies: jar, ip: options.ip ?? newIp(), requestId: options.requestId },
  );
const startReset = (jar: Jar) =>
  t.post("/auth/2fa/reset", undefined, { cookies: jar, ip: newIp() });
const confirmReset = (jar: Jar, code: string, options: CallOptions = {}) =>
  t.post(
    "/auth/2fa/reset/confirm",
    { code },
    { cookies: jar, ip: options.ip ?? newIp(), requestId: options.requestId },
  );
const me = (jar: Jar) => t.request("GET", "/auth/me", { cookies: jar });

/** Username and password, then a code; the HTTP status of the code step. */
async function signInWith(username: string, password: string, code: () => string) {
  t.clock.advance({ seconds: 30 });
  const ip = newIp();
  const first = await t.post("/auth/sign-in", { username, password }, { ip });
  if (first.status !== 200) return first.status;
  return (
    await t.post("/auth/sign-in/code", { mfaToken: first.body.mfaToken, code: code() }, { ip })
  ).status;
}

/** The secret of an otpauth:// address, decoded from base32. */
function secretOf(uri: string): Buffer {
  const text = new URL(uri).searchParams.get("secret") ?? "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

const codeOf = (secret: Buffer) => () => totpCode(secret, totpStep(t.clock.now()));

async function auditRows(requestId: string) {
  const { rows } = await t.client.query<{ action: string; details: Record<string, unknown> }>(
    "SELECT action, details FROM platform_audit_event WHERE request_id = $1 ORDER BY created_at, id",
    [requestId],
  );
  return rows;
}

async function userRow(id: string) {
  const { rows } = await t.client.query<{ status: string; failed_login_count: number }>(
    "SELECT status::text, failed_login_count FROM platform_user WHERE id = $1",
    [id],
  );
  return rows[0]!;
}

async function sessionIdOf(jar: Jar): Promise<string> {
  const reply = await t.request("GET", "/auth/sessions", { cookies: jar });
  const sessions = reply.body.sessions as { id: string; current: boolean }[];
  return sessions.find((session) => session.current)!.id;
}

const NEW_PASSWORD = "made-up-new-password-1";

describe("POST /auth/password", () => {
  it("needs a fresh 2FA code", async () => {
    const staff = await t.createStaff({ role: "support" });
    const jar = await signIn(staff);
    const reply = await changePassword(jar, staff.password, NEW_PASSWORD);
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: { code: "mfa_required" } });
  });

  it("changes the password, ends the other sessions and open sign-in steps, keeps this one", async () => {
    const { staff, jar } = await ready();
    const other = await signIn(staff);
    const otherId = await sessionIdOf(other);
    t.clock.advance({ seconds: 1 });
    const openStep = await t.post(
      "/auth/sign-in",
      { username: staff.username, password: staff.password },
      { ip: newIp() },
    );

    const requestId = newRequestId();
    const reply = await changePassword(jar, staff.password, NEW_PASSWORD, { requestId });
    expect(reply.status).toBe(204);

    expect((await me(jar)).status).toBe(200);
    expect((await me(other)).status).toBe(401);
    t.clock.advance({ seconds: 30 });
    const late = await t.post(
      "/auth/sign-in/code",
      { mfaToken: openStep.body.mfaToken, code: staff.code() },
      { ip: newIp() },
    );
    expect(late.status).toBe(401);

    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(401);
    expect(await signInWith(staff.username, NEW_PASSWORD, () => staff.code())).toBe(200);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual([
      "auth.session.revoked",
      "auth.password.changed",
    ]);
    expect(audit[0]?.details).toMatchObject({ sessionId: otherId, reason: "password_changed" });
    expect(audit[1]?.details).toMatchObject({ revokedSessions: 1 });
    const text = JSON.stringify(audit);
    expect(text).not.toContain(staff.password);
    expect(text).not.toContain(NEW_PASSWORD);
  });

  it("refuses a wrong current password, counts it, and changes nothing", async () => {
    const { staff, jar } = await ready();
    const requestId = newRequestId();
    const reply = await changePassword(jar, "made-up-wrong-password", NEW_PASSWORD, { requestId });
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({
      error: { code: "wrong_password", message: ACCOUNT_MESSAGES.wrong_password },
    });
    expect(await userRow(staff.id)).toEqual({ status: "active", failed_login_count: 1 });
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.password.change_failed"]);
    expect(audit[0]?.details).toMatchObject({ reason: "wrong_password" });
    expect(JSON.stringify(audit)).not.toContain("made-up-wrong-password");
    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(200);
  });

  it("locks the account after 5 wrong current passwords, ending this session too", async () => {
    const { staff, jar } = await ready();
    const ip = newIp();
    for (let i = 0; i < 5; i += 1) {
      expect((await changePassword(jar, `made-up-wrong-${i}`, NEW_PASSWORD, { ip })).status).toBe(
        400,
      );
    }
    expect((await userRow(staff.id)).status).toBe("locked");
    expect((await me(jar)).status).toBe(401);
  });

  it("applies the 12 to 128 character rule to the new password", async () => {
    const { staff, jar } = await ready();
    let reply = await changePassword(jar, staff.password, "made-up-11c");
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ error: { code: "password_rule" } });
    reply = await changePassword(jar, staff.password, "x".repeat(129));
    expect(reply.status).toBe(400);
    expect(reply.body).toMatchObject({ error: { code: "password_rule" } });
    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(200);
  });

  it("stops an address after 20 failures in 15 minutes", async () => {
    const ip = newIp();
    for (let i = 0; i < 4; i += 1) {
      const { jar } = await ready();
      for (let j = 0; j < 4; j += 1) {
        await changePassword(jar, `made-up-wrong-${i}-${j}`, NEW_PASSWORD, { ip });
      }
    }
    const { staff, jar } = await ready();
    for (let j = 0; j < 4; j += 1) {
      await changePassword(jar, `made-up-wrong-last-${j}`, NEW_PASSWORD, { ip });
    }
    const reply = await changePassword(jar, staff.password, NEW_PASSWORD, { ip });
    expect(reply.status).toBe(429);
    expect(reply.body).toMatchObject({ error: { code: "too_many_attempts" } });
  });

  it("answers 422 invalid_input for a malformed body", async () => {
    const { jar } = await ready();
    const reply = await t.post("/auth/password", { currentPassword: "" }, { cookies: jar });
    expect(reply.status).toBe(422);
    expect(reply.body).toMatchObject({ error: { code: "invalid_input" } });
  });
});

describe("POST /auth/2fa/reset and /confirm", () => {
  it("needs a fresh 2FA code", async () => {
    const staff = await t.createStaff({ role: "support" });
    const jar = await signIn(staff);
    expect((await startReset(jar)).status).toBe(403);
    expect((await confirmReset(jar, "123456")).status).toBe(403);
  });

  it("swaps the new secret in after a code from it, and ends the other sessions", async () => {
    const { staff, jar } = await ready();
    const other = await signIn(staff);
    const otherId = await sessionIdOf(other);

    const started = await startReset(jar);
    expect(started.status).toBe(200);
    expect(started.body).toEqual({
      otpauthUri: expect.stringMatching(/^otpauth:\/\/totp\/.+secret=[A-Z2-7]+/),
      expiresAt: new Date(t.clock.now().getTime() + 5 * 60_000).toISOString(),
    });
    const newCode = codeOf(secretOf(started.body.otpauthUri as string));

    // Until confirmed, the current app still works.
    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(200);
    t.clock.advance({ seconds: 30 });
    const openStep = await t.post(
      "/auth/sign-in",
      { username: staff.username, password: staff.password },
      { ip: newIp() },
    );

    const requestId = newRequestId();
    const reply = await confirmReset(jar, newCode(), { requestId });
    expect(reply.status).toBe(204);

    expect((await me(jar)).status).toBe(200);
    expect((await me(other)).status).toBe(401);
    t.clock.advance({ seconds: 30 });
    const late = await t.post(
      "/auth/sign-in/code",
      { mfaToken: openStep.body.mfaToken, code: newCode() },
      { ip: newIp() },
    );
    expect(late.status).toBe(401);
    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(401);
    expect(await signInWith(staff.username, staff.password, newCode)).toBe(200);

    const audit = await auditRows(requestId);
    // The other session, and the one the old-app sign-in above opened.
    expect(audit.map((row) => row.action)).toEqual([
      "auth.session.revoked",
      "auth.session.revoked",
      "auth.2fa.reset",
    ]);
    expect(audit[0]?.details).toMatchObject({ sessionId: otherId, reason: "2fa_reset" });
    expect(audit[1]?.details).toMatchObject({ reason: "2fa_reset" });
    expect(audit[2]?.details).toMatchObject({ revokedSessions: 2 });
    expect(JSON.stringify(audit)).not.toContain("otpauth");

    // Used up: confirming again needs a new start.
    t.clock.advance({ seconds: 30 });
    expect((await confirmReset(jar, newCode())).status).toBe(409);
  });

  it("refuses a wrong code without touching the account lock, and keeps the new secret waiting", async () => {
    const { staff, jar } = await ready();
    const started = await startReset(jar);
    const newCode = codeOf(secretOf(started.body.otpauthUri as string));

    const requestId = newRequestId();
    const reply = await confirmReset(jar, staff.code(), { requestId });
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({
      error: { code: "wrong_code", message: ACCOUNT_MESSAGES.wrong_code },
    });
    expect((await userRow(staff.id)).failed_login_count).toBe(0);
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.mfa.failed"]);
    expect(audit[0]?.details).toMatchObject({ reason: "wrong_code", purpose: "2fa_reset" });

    expect((await confirmReset(jar, newCode())).status).toBe(204);
  });

  it("answers 409 no_pending_reset without a start, from another session, or after 5 minutes", async () => {
    const { staff, jar } = await ready();
    expect((await confirmReset(jar, "123456")).body).toEqual({
      error: { code: "no_pending_reset", message: ACCOUNT_MESSAGES.no_pending_reset },
    });

    const started = await startReset(jar);
    const newCode = codeOf(secretOf(started.body.otpauthUri as string));
    const other = await signIn(staff);
    await confirmMfa(staff, other);
    expect((await confirmReset(other, newCode())).status).toBe(409);

    t.clock.advance({ minutes: 4, seconds: 1 });
    await confirmMfa(staff, jar);
    expect((await confirmReset(jar, newCode())).status).toBe(409);
    // The old app is still the one in use.
    expect(await signInWith(staff.username, staff.password, () => staff.code())).toBe(200);
  });

  it("cancels open passkey challenges", async () => {
    const { jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const regOptions = await t.post("/auth/passkeys/options", undefined, { cookies: jar });
    const added = await t.post(
      "/auth/passkeys",
      { response: device.register(regOptions.body as { challenge: string }), name: "Test key" },
      { cookies: jar },
    );
    expect(added.status).toBe(201);
    const stepUpOptions = await t.post("/auth/mfa/passkey/options", undefined, { cookies: jar });

    const started = await startReset(jar);
    const newCode = codeOf(secretOf(started.body.otpauthUri as string));
    expect((await confirmReset(jar, newCode())).status).toBe(204);

    const late = await t.post(
      "/auth/mfa/passkey",
      { response: device.authenticate(stepUpOptions.body as { challenge: string }) },
      { cookies: jar, ip: newIp() },
    );
    expect(late.status).toBe(400);
    expect(late.body).toMatchObject({ error: { code: "passkey_failed" } });
  });

  it("stops an address after 20 wrong codes in 15 minutes", async () => {
    const { staff, jar } = await ready();
    await startReset(jar);
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      expect((await confirmReset(jar, "000000", { ip })).status).toBe(400);
    }
    const reply = await confirmReset(jar, "000000", { ip });
    expect(reply.status).toBe(429);
    expect((await userRow(staff.id)).status).toBe("active");
  });
});
