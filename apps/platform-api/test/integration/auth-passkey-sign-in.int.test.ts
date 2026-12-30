import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PASSKEY_MESSAGES } from "../../src/modules/auth/passkeys/passkeys.service.js";
import { SoftwareAuthenticator } from "../software-authenticator.js";
import { ADMIN_ORIGIN, type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.60.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `passkey-sign-in-${(requestCounter += 1)}`;

type Jar = Record<string, string>;
type Options = { challenge: string };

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

async function confirmMfa(staff: TestStaff, jar: Jar): Promise<void> {
  t.clock.advance({ seconds: 30 });
  const reply = await t.post("/auth/mfa", { code: staff.code() }, { cookies: jar });
  if (reply.status !== 204) throw new Error(`MFA confirm failed with ${reply.status}`);
}

/** A person with one passkey saved, and the device that holds it. */
async function withPasskey(counter = 0) {
  const staff = await t.createStaff({ role: "support" });
  const jar = await signIn(staff);
  await confirmMfa(staff, jar);
  const device = new SoftwareAuthenticator(ADMIN_ORIGIN, { counter });
  const opts = await t.post("/auth/passkeys/options", undefined, { cookies: jar });
  const added = await t.post(
    "/auth/passkeys",
    { response: device.register(opts.body as Options), name: "Test key" },
    { cookies: jar },
  );
  if (added.status !== 201) throw new Error(`passkey add failed with ${added.status}`);
  return { staff, jar, device, passkeyId: added.body.id as string };
}

/** Step 1 (username and password): the step token. */
async function passwordStep(staff: TestStaff, ip = newIp()): Promise<string> {
  t.clock.advance({ seconds: 1 });
  const reply = await t.post(
    "/auth/sign-in",
    { username: staff.username, password: staff.password },
    { ip },
  );
  if (reply.status !== 200) throw new Error(`password step failed with ${reply.status}`);
  return reply.body.mfaToken as string;
}

const signInOptions = (mfaToken: string, ip = newIp()) =>
  t.post("/auth/sign-in/passkey/options", { mfaToken }, { ip });
const signInPasskey = (mfaToken: string, response: unknown, ip = newIp(), requestId?: string) =>
  t.post("/auth/sign-in/passkey", { mfaToken, response }, { ip, requestId });
const stepUpOptions = (jar: Jar) =>
  t.post("/auth/mfa/passkey/options", undefined, { cookies: jar });
const stepUp = (jar: Jar, response: unknown, requestId?: string) =>
  t.post("/auth/mfa/passkey", { response }, { cookies: jar, requestId });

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
  const { rows } = await t.client.query<{ status: string; failed_login_count: number }>(
    "SELECT status::text, failed_login_count FROM platform_user WHERE id = $1",
    [id],
  );
  return rows[0]!;
}

async function passkeyRow(id: string) {
  const { rows } = await t.client.query<{
    sign_count: number;
    last_used_at: Date | null;
    counter_mismatch_at: Date | null;
  }>(
    "SELECT sign_count::int AS sign_count, last_used_at, counter_mismatch_at FROM platform_passkey WHERE id = $1",
    [id],
  );
  return rows[0];
}

const SIGN_IN_FAILED = { message: "Sign-in failed" };
const PASSKEY_FAILED = {
  error: { code: "passkey_failed", message: PASSKEY_MESSAGES.passkey_failed },
};
const NO_PASSKEY = { error: { code: "no_passkey", message: PASSKEY_MESSAGES.no_passkey } };

describe("passkey instead of the 2FA code at sign-in", () => {
  it("signs in, resets the failed count, updates the passkey and audits the method", async () => {
    const { staff, device, passkeyId } = await withPasskey();
    await t.client.query("UPDATE platform_user SET failed_login_count = 3 WHERE id = $1", [
      staff.id,
    ]);
    const token = await passwordStep(staff);
    const opts = await signInOptions(token);
    expect(opts.status).toBe(200);
    expect(opts.body).toMatchObject({
      rpId: "localhost",
      userVerification: "required",
      timeout: 5 * 60_000,
      allowCredentials: [expect.objectContaining({ id: device.credentialId })],
    });

    const requestId = newRequestId();
    const reply = await signInPasskey(
      token,
      device.authenticate(opts.body as Options),
      undefined,
      requestId,
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ user: { id: staff.id, name: staff.name, role: "support" } });
    expect(reply.cookies.platform_access).toBeTruthy();
    expect(reply.cookies.platform_refresh).toBeTruthy();

    const me = await t.request("GET", "/auth/me", { cookies: reply.cookies });
    expect(me.status).toBe(200);
    expect(await userRow(staff.id)).toEqual({ status: "active", failed_login_count: 0 });
    expect(await passkeyRow(passkeyId)).toMatchObject({
      sign_count: 1,
      last_used_at: t.clock.now(),
      counter_mismatch_at: null,
    });
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.sign_in.succeeded"]);
    expect(audit[0]?.details).toMatchObject({ method: "passkey" });
    expect(JSON.stringify(audit)).not.toContain(opts.body.challenge as string);

    // The step token is used up.
    const again = await signInOptions(token);
    expect(again.status).toBe(401);
  });

  it("refuses a device that didn't verify the user, counts it, and keeps the token usable", async () => {
    const { staff, device } = await withPasskey();
    const token = await passwordStep(staff);
    let opts = await signInOptions(token);
    const requestId = newRequestId();
    const reply = await signInPasskey(
      token,
      device.authenticate(opts.body as Options, { userVerified: false }),
      undefined,
      requestId,
    );
    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(SIGN_IN_FAILED);
    expect((await userRow(staff.id)).failed_login_count).toBe(1);
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.passkey.failed"]);
    expect(audit[0]?.details).toMatchObject({ step: "sign_in", reason: "verification" });

    opts = await signInOptions(token);
    expect((await signInPasskey(token, device.authenticate(opts.body as Options))).status).toBe(
      200,
    );
    expect((await userRow(staff.id)).failed_login_count).toBe(0);
  });

  it("refuses an answer from another origin", async () => {
    const { staff, device } = await withPasskey();
    const token = await passwordStep(staff);
    const opts = await signInOptions(token);
    const reply = await signInPasskey(
      token,
      device.authenticate(opts.body as Options, { origin: "http://localhost:3999" }),
    );
    expect(reply.status).toBe(401);
  });

  it("refuses a challenge used twice, or one given for another step token", async () => {
    const { staff, device } = await withPasskey();
    const tokenA = await passwordStep(staff);
    const tokenB = await passwordStep(staff);
    const opts = await signInOptions(tokenA);
    const answer = device.authenticate(opts.body as Options);

    let requestId = newRequestId();
    expect((await signInPasskey(tokenB, answer, undefined, requestId)).status).toBe(401);
    expect((await auditRows(requestId))[0]?.details).toMatchObject({ reason: "challenge" });

    // Presenting it to the wrong token used it up.
    requestId = newRequestId();
    expect((await signInPasskey(tokenA, answer, undefined, requestId)).status).toBe(401);
    expect((await auditRows(requestId))[0]?.details).toMatchObject({ reason: "challenge" });
  });

  it("refuses another person's passkey", async () => {
    const { staff } = await withPasskey();
    const other = await withPasskey();
    const token = await passwordStep(staff);
    const opts = await signInOptions(token);
    const reply = await signInPasskey(token, other.device.authenticate(opts.body as Options));
    expect(reply.status).toBe(401);
  });

  it("flags a passkey whose counter went backwards, counts it, and keeps it registered", async () => {
    const { staff, device, passkeyId } = await withPasskey(5);
    await t.client.query("UPDATE platform_passkey SET sign_count = 10 WHERE id = $1", [passkeyId]);
    const token = await passwordStep(staff);
    const opts = await signInOptions(token);
    const requestId = newRequestId();
    const reply = await signInPasskey(
      token,
      device.authenticate(opts.body as Options, { counter: 10 }),
      undefined,
      requestId,
    );
    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(SIGN_IN_FAILED);
    expect((await userRow(staff.id)).failed_login_count).toBe(1);
    expect(await passkeyRow(passkeyId)).toMatchObject({
      sign_count: 10,
      counter_mismatch_at: t.clock.now(),
    });
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.passkey.counter_mismatch"]);
    expect(audit[0]?.details).toMatchObject({
      step: "sign_in",
      credentialId: device.credentialId,
      name: "Test key",
    });
  });

  it("allows a device that always reports a counter of 0", async () => {
    const { staff, device, passkeyId } = await withPasskey();
    for (let i = 0; i < 2; i += 1) {
      const token = await passwordStep(staff);
      const opts = await signInOptions(token);
      const reply = await signInPasskey(
        token,
        device.authenticate(opts.body as Options, { counter: 0 }),
      );
      expect(reply.status).toBe(200);
    }
    expect((await passkeyRow(passkeyId))?.sign_count).toBe(0);
  });

  it("locks the account after 5 failures", async () => {
    const { staff, device } = await withPasskey();
    const token = await passwordStep(staff);
    for (let i = 0; i < 5; i += 1) {
      const opts = await signInOptions(token);
      const reply = await signInPasskey(
        token,
        device.authenticate(opts.body as Options, { userVerified: false }),
      );
      expect(reply.status).toBe(401);
    }
    expect((await userRow(staff.id)).status).toBe("locked");
    // The step token ended with the lock.
    expect((await signInOptions(token)).status).toBe(401);
  });

  it("ends the step token of a person disabled after the password step", async () => {
    const { staff } = await withPasskey();
    const token = await passwordStep(staff);
    await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [staff.id]);
    expect((await signInOptions(token)).status).toBe(401);
  });

  it("answers 409 no_passkey when the person has none, and 401 for an unknown token", async () => {
    const staff = await t.createStaff({ role: "support" });
    const token = await passwordStep(staff);
    const reply = await signInOptions(token);
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual(NO_PASSKEY);
    expect((await signInOptions("made-up-token")).status).toBe(401);
  });

  it("stops an address after 20 failures in 15 minutes", async () => {
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      expect((await signInOptions(`made-up-${i}`, ip)).status).toBe(401);
    }
    expect((await signInOptions("made-up-last", ip)).status).toBe(429);
  });

  it("answers 422 invalid_input for a malformed body", async () => {
    const reply = await t.post("/auth/sign-in/passkey", { mfaToken: "x", response: {} }, {});
    expect(reply.status).toBe(422);
    expect(reply.body).toMatchObject({ error: { code: "invalid_input" } });
  });
});

describe("passkey instead of the code at the extra 2FA prompt", () => {
  it("confirms the session for actions marked MFA and audits the method", async () => {
    const { staff, device, passkeyId } = await withPasskey();
    const jar = await signIn(staff);
    expect((await t.post("/auth/passkeys/options", undefined, { cookies: jar })).status).toBe(403);

    const opts = await stepUpOptions(jar);
    expect(opts.status).toBe(200);
    const requestId = newRequestId();
    const reply = await stepUp(jar, device.authenticate(opts.body as Options), requestId);
    expect(reply.status).toBe(204);

    expect((await t.post("/auth/passkeys/options", undefined, { cookies: jar })).status).toBe(200);
    expect((await passkeyRow(passkeyId))?.sign_count).toBe(1);
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.mfa.verified"]);
    expect(audit[0]?.details).toMatchObject({ method: "passkey" });
  });

  it("answers 400 passkey_failed and counts a failure toward the lock", async () => {
    const { staff, device } = await withPasskey();
    const jar = await signIn(staff);
    const opts = await stepUpOptions(jar);
    const requestId = newRequestId();
    const reply = await stepUp(
      jar,
      device.authenticate(opts.body as Options, { userVerified: false }),
      requestId,
    );
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual(PASSKEY_FAILED);
    expect((await userRow(staff.id)).failed_login_count).toBe(1);
    expect((await auditRows(requestId))[0]?.details).toMatchObject({
      step: "step_up",
      reason: "verification",
    });
    expect((await t.post("/auth/passkeys/options", undefined, { cookies: jar })).status).toBe(403);
  });

  it("refuses a challenge given to another session", async () => {
    const { staff, device } = await withPasskey();
    const jarA = await signIn(staff);
    const jarB = await signIn(staff);
    const opts = await stepUpOptions(jarA);
    const reply = await stepUp(jarB, device.authenticate(opts.body as Options));
    expect(reply.status).toBe(400);
  });

  it("flags a counter that went backwards", async () => {
    const { staff, device, passkeyId } = await withPasskey(5);
    await t.client.query("UPDATE platform_passkey SET sign_count = 10 WHERE id = $1", [passkeyId]);
    const jar = await signIn(staff);
    const opts = await stepUpOptions(jar);
    const reply = await stepUp(jar, device.authenticate(opts.body as Options, { counter: 9 }));
    expect(reply.status).toBe(400);
    expect((await passkeyRow(passkeyId))?.counter_mismatch_at).toEqual(t.clock.now());
  });

  it("answers 409 no_passkey when the person has none, and 401 when not signed in", async () => {
    const staff = await t.createStaff({ role: "support" });
    const jar = await signIn(staff);
    const reply = await stepUpOptions(jar);
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual(NO_PASSKEY);
    expect((await stepUpOptions({})).status).toBe(401);
  });
});
