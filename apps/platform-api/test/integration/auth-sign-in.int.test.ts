import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../../src/modules/auth/password.js";
import { totpStep } from "../../src/modules/auth/totp.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

const GENERIC = '{"message":"Sign-in failed"}';

let t: AuthApp;
let ipCounter = 0;
/** A new made-up client IP for each test, so IP limits never leak between tests. */
const newIp = () => `198.51.100.${(ipCounter += 1)}`;

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

async function passwordStep(staff: TestStaff, ip: string, password = staff.password) {
  return t.post("/auth/sign-in", { username: staff.username, password }, { ip });
}

async function mfaToken(staff: TestStaff, ip: string): Promise<string> {
  const reply = await passwordStep(staff, ip);
  expect(reply.status).toBe(200);
  return reply.body.mfaToken as string;
}

async function codeStep(token: string, code: string, ip: string) {
  return t.post("/auth/sign-in/code", { mfaToken: token, code }, { ip });
}

async function userRow(id: string) {
  const { rows } = await t.client.query<{
    status: string;
    failed_login_count: number;
    locked_until: Date | null;
    last_login_at: Date | null;
    totp_last_used_step: string | null;
  }>(
    `SELECT status::text, failed_login_count, locked_until, last_login_at, totp_last_used_step
     FROM platform_user WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function openSession(userId: string): Promise<string> {
  const { rows } = await t.client.query<{ id: string }>(
    `INSERT INTO platform_session (platform_user_id, refresh_token_hash, expires_at)
     VALUES ($1, gen_random_uuid()::text, now() + interval '12 hours') RETURNING id`,
    [userId],
  );
  return rows[0]?.id as string;
}

async function sessionRevoked(id: string): Promise<boolean> {
  const { rows } = await t.client.query<{ revoked: boolean }>(
    "SELECT revoked_at IS NOT NULL AS revoked FROM platform_session WHERE id = $1",
    [id],
  );
  return rows[0]?.revoked as boolean;
}

/** n failed password attempts. */
async function wrongPasswords(staff: TestStaff, ip: string, n: number) {
  for (let i = 0; i < n; i += 1) {
    expect((await passwordStep(staff, ip, "made-up-wrong-password")).status).toBe(401);
  }
}

describe("a full sign-in", () => {
  it("takes the password, then the code, and returns the user", async () => {
    const staff = await t.createStaff({ role: "support" });
    const ip = newIp();
    const token = await mfaToken(staff, ip);
    expect(token).toMatch(/^[\w-]{43}$/);

    const reply = await codeStep(token, staff.code(), ip);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ user: { id: staff.id, name: staff.name, role: "support" } });

    const row = await userRow(staff.id);
    expect(row).toMatchObject({ status: "active", failed_login_count: 0 });
    expect(row?.last_login_at?.toISOString()).toBe(t.clock.now().toISOString());
    expect(row?.totp_last_used_step).toBe(String(totpStep(t.clock.now())));
  });

  it("accepts a code with spaces and a username in another case", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const reply = await t.post(
      "/auth/sign-in",
      { username: staff.username.toUpperCase(), password: staff.password },
      { ip },
    );
    const code = staff.code();
    const done = await codeStep(
      reply.body.mfaToken as string,
      `${code.slice(0, 3)} ${code.slice(3)}`,
      ip,
    );
    expect(done.status).toBe(200);
  });

  it("refuses the same code a second time (replay)", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const code = staff.code();
    expect((await codeStep(await mfaToken(staff, ip), code, ip)).status).toBe(200);
    expect((await codeStep(await mfaToken(staff, ip), code, ip)).text).toBe(GENERIC);
  });

  it("answers a body that is not valid with 400, not a sign-in failure", async () => {
    const reply = await t.post("/auth/sign-in", { username: "" }, { ip: newIp() });
    expect(reply.status).toBe(400);
    expect(reply.text).not.toContain("Sign-in failed");
  });
});

describe("failures", () => {
  it("get the same 401 body for every reason", async () => {
    const ip = newIp();
    const active = await t.createStaff();
    const locked = await t.createStaff({ status: "locked" });
    await t.client.query("UPDATE platform_user SET locked_until = $2 WHERE id = $1", [
      locked.id,
      new Date(t.clock.now().getTime() + 60_000),
    ]);
    const disabled = await t.createStaff({ status: "disabled" });
    const invited = await t.createStaff({ status: "invited" });

    const replies = [
      await t.post("/auth/sign-in", { username: "made-up-nobody", password: "x" }, { ip }),
      await passwordStep(active, ip, "made-up-wrong-password"),
      await passwordStep(locked, ip),
      await passwordStep(disabled, ip),
      await passwordStep(invited, ip),
      await codeStep(await mfaToken(active, ip), "000000", ip),
      await codeStep("made-up-token", active.code(), ip),
    ];
    for (const reply of replies) {
      expect(reply.status).toBe(401);
      expect(reply.text).toBe(GENERIC);
    }
  });

  it("lock the account at 5, counting wrong passwords and wrong codes together", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const session = await openSession(staff.id);

    await wrongPasswords(staff, ip, 3);
    const token = await mfaToken(staff, ip);
    expect((await codeStep(token, staff.code(5), ip)).status).toBe(401);
    expect((await userRow(staff.id))?.failed_login_count).toBe(4);
    expect((await codeStep(token, staff.code(5), ip)).status).toBe(401);

    const row = await userRow(staff.id);
    expect(row).toMatchObject({ status: "locked", failed_login_count: 5 });
    expect(row?.locked_until?.getTime()).toBe(t.clock.now().getTime() + 15 * 60_000);
    // locking ends the user's sessions and uses the MFA token up
    expect(await sessionRevoked(session)).toBe(true);
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
    // the right password is refused at step 1 while locked
    expect((await passwordStep(staff, ip)).text).toBe(GENERIC);
  });

  it("reset the count only after the whole sign-in succeeds", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    await wrongPasswords(staff, ip, 4);
    const token = await mfaToken(staff, ip);
    expect((await userRow(staff.id))?.failed_login_count).toBe(4);
    expect((await codeStep(token, staff.code(), ip)).status).toBe(200);
    expect((await userRow(staff.id))?.failed_login_count).toBe(0);
  });
});

describe("locked and disabled accounts", () => {
  it("stay locked for 15 minutes, then the next attempt clears the lock", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    await wrongPasswords(staff, ip, 5);
    expect((await userRow(staff.id))?.status).toBe("locked");

    t.clock.advance({ minutes: 14, seconds: 59 });
    expect((await passwordStep(staff, ip)).status).toBe(401);
    t.clock.advance({ seconds: 1 });

    // The lock is cleared before the password is checked: a fresh 5 tries.
    await wrongPasswords(staff, ip, 1);
    expect(await userRow(staff.id)).toMatchObject({ status: "active", failed_login_count: 1 });
    const token = await mfaToken(staff, ip);
    expect((await codeStep(token, staff.code(), ip)).status).toBe(200);
  });

  it("refuse disabled and invited users at step 1, even with the right password", async () => {
    const ip = newIp();
    for (const status of ["disabled", "invited"] as const) {
      const staff = await t.createStaff({ status });
      expect((await passwordStep(staff, ip)).text).toBe(GENERIC);
    }
  });
});

describe("the MFA token", () => {
  it("expires after 5 minutes", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const token = await mfaToken(staff, ip);
    t.clock.advance({ minutes: 5 });
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
  });

  it("survives a wrong code, and is used up by a correct one", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const token = await mfaToken(staff, ip);
    expect((await codeStep(token, staff.code(5), ip)).status).toBe(401);
    expect((await codeStep(token, staff.code(), ip)).status).toBe(200);
    t.clock.advance({ seconds: 30 });
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
  });

  it("ends when the user is disabled after step 1", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const token = await mfaToken(staff, ip);
    await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [staff.id]);
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
    await t.client.query("UPDATE platform_user SET status = 'active' WHERE id = $1", [staff.id]);
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
  });

  it("ends when the password changes after step 1", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const token = await mfaToken(staff, ip);
    await t.client.query("UPDATE platform_user SET password_hash = $2 WHERE id = $1", [
      staff.id,
      await hashPassword("made-up-new-password"),
    ]);
    expect((await codeStep(token, staff.code(), ip)).text).toBe(GENERIC);
  });
});

describe("the per-IP limit", () => {
  it("refuses an IP with 429 after 20 failures, even with the right details", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      const reply = await t.post(
        "/auth/sign-in",
        { username: `made-up-nobody-${i}`, password: "x" },
        { ip },
      );
      expect(reply.status).toBe(401);
    }
    const limited = await passwordStep(staff, ip);
    expect(limited.status).toBe(429);
    expect(limited.text).toBe(GENERIC);
    // another address is not affected
    expect((await passwordStep(staff, newIp())).status).toBe(200);
    // after 15 minutes the old failures no longer count
    t.clock.advance({ minutes: 15 });
    expect((await passwordStep(staff, ip)).status).toBe(200);
  });

  it("counts failures only", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    for (let i = 0; i < 25; i += 1) {
      expect((await passwordStep(staff, ip)).status).toBe(200);
    }
  });

  it("counts code failures too", async () => {
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      expect((await codeStep(`made-up-token-${i}`, "000000", ip)).status).toBe(401);
    }
    expect((await codeStep("made-up-token", "000000", ip)).status).toBe(429);
  });
});
