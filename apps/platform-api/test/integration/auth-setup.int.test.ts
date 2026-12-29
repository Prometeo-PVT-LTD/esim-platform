import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { createOwner, renewOwnerLink } from "../../src/modules/auth/create-owner-command.js";
import { inviteStaff } from "../../src/modules/auth/invites.js";
import { totpCode, totpStep } from "../../src/modules/auth/totp.js";
import { type AuthApp, startAuthApp } from "./auth-app.js";

let t: AuthApp;
let prisma: PrismaService;
let counter = 0;
let ipCounter = 0;
const newIp = () => `192.0.2.${(ipCounter += 1)}`;
const PASSWORD = "made-up-setup-password";

beforeAll(async () => {
  t = await startAuthApp();
  prisma = t.app.get(PrismaService);
});

afterAll(async () => {
  await t?.close();
});

/** An invited operator with a setup link (the same flow as the owner's). */
async function invited() {
  counter += 1;
  const username = `new.staff.${counter}`;
  const role = await prisma.platformRole.findUniqueOrThrow({ where: { code: "operator" } });
  const { userId, token } = await prisma.$transaction((tx) =>
    inviteStaff(
      tx,
      {
        email: `${username}@example.com`,
        username,
        name: `New Staff ${counter}`,
        roleId: role.id,
        invitedById: null,
      },
      t.clock.now(),
    ),
  );
  return { userId, token, username, name: `New Staff ${counter}` };
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The secret bytes in an otpauth:// address (base32 has no padding here). */
function secretOf(uri: string): Buffer {
  const text = new URL(uri).searchParams.get("secret") ?? "";
  let bits = "";
  for (const char of text) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  const bytes = bits.match(/.{8}/g) ?? [];
  return Buffer.from(bytes.map((byte) => Number.parseInt(byte, 2)));
}

const codeNow = (secret: Buffer, steps = 0) =>
  totpCode(secret, totpStep(t.clock.now()) + BigInt(steps));

const info = (token: string) => t.request("GET", `/auth/setup/${token}`);
const setPassword = (token: string, password = PASSWORD) =>
  t.post(`/auth/setup/${token}/password`, { password });
const confirm = (token: string, code: string, ip = newIp()) =>
  t.post(`/auth/setup/${token}/totp`, { code }, { ip });

describe("the setup link", () => {
  it("takes an invited person through password and 2FA, then they sign in normally", async () => {
    const staff = await invited();
    expect((await info(staff.token)).body).toEqual({
      username: staff.username,
      name: staff.name,
      step: "password",
    });

    const step1 = await setPassword(staff.token);
    expect(step1.status).toBe(200);
    const uri = step1.body.otpauthUri as string;
    expect(uri).toMatch(
      /^otpauth:\/\/totp\/eSIM%20Platform%3Anew\.staff\.\d+\?secret=[A-Z2-7]{32}&/,
    );
    expect((await info(staff.token)).body.step).toBe("code");

    const secret = secretOf(uri);
    const step2 = await confirm(staff.token, codeNow(secret));
    expect(step2.status).toBe(204);
    expect(step2.setCookies).toEqual([]);

    const { rows } = await t.client.query(
      "SELECT status, totp_last_used_step::text AS step FROM platform_user WHERE id = $1",
      [staff.userId],
    );
    expect(rows[0]).toEqual({ status: "active", step: String(totpStep(t.clock.now())) });
    const invite = await t.client.query(
      "SELECT accepted_at FROM platform_invite WHERE email = $1",
      [`${staff.username}@example.com`],
    );
    expect(invite.rows[0].accepted_at.toISOString()).toBe(t.clock.now().toISOString());

    // the link is used up
    expect((await info(staff.token)).status).toBe(404);
    expect((await confirm(staff.token, codeNow(secret, 1))).status).toBe(404);

    // a normal sign-in works; the code used during setup does not work again
    const ip = newIp();
    const first = await t.post(
      "/auth/sign-in",
      { username: staff.username, password: PASSWORD },
      { ip },
    );
    expect(first.status).toBe(200);
    const reused = await t.post(
      "/auth/sign-in/code",
      { mfaToken: first.body.mfaToken, code: codeNow(secret) },
      { ip },
    );
    expect(reused.status).toBe(401);
    t.clock.advance({ seconds: 30 });
    const done = await t.post(
      "/auth/sign-in/code",
      { mfaToken: first.body.mfaToken, code: codeNow(secret) },
      { ip },
    );
    expect(done.status).toBe(200);
  });

  it("gives the same 404 for an unknown, expired or revoked link", async () => {
    const message = { message: "This setup link is not valid" };
    expect((await info("made-up-token")).body).toEqual(message);
    expect((await setPassword("made-up-token")).status).toBe(404);

    const expiring = await invited();
    t.clock.advance({ hours: 24 });
    expect((await info(expiring.token)).body).toEqual(message);
    expect((await setPassword(expiring.token)).status).toBe(404);

    const revoked = await invited();
    await t.client.query("UPDATE platform_invite SET revoked_at = now() WHERE email = $1", [
      `${revoked.username}@example.com`,
    ]);
    expect((await info(revoked.token)).status).toBe(404);
  });

  it("stops working when the person is no longer invited", async () => {
    const staff = await invited();
    await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [
      staff.userId,
    ]);
    expect((await info(staff.token)).status).toBe(404);
  });
});

describe("setup step 1: the password", () => {
  it("applies the length rules", async () => {
    const staff = await invited();
    expect((await setPassword(staff.token, "too-short")).body).toEqual({
      message: "The password must be at least 12 characters",
    });
    expect((await setPassword(staff.token, "x".repeat(129))).body).toEqual({
      message: "The password must be at most 128 characters",
    });
    expect((await setPassword(staff.token, "")).status).toBe(400);
    expect((await info(staff.token)).body.step).toBe("password");
  });

  it("works only once: the 2FA secret is never shown again", async () => {
    const staff = await invited();
    expect((await setPassword(staff.token)).status).toBe(200);
    const again = await setPassword(staff.token, "another-made-up-password");
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ message: "The password is already set" });
  });

  it("sets it once when two requests arrive together", async () => {
    const staff = await invited();
    const replies = await Promise.all([setPassword(staff.token), setPassword(staff.token)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("stores the password hashed and the 2FA secret encrypted", async () => {
    const staff = await invited();
    const reply = await setPassword(staff.token);
    const { rows } = await t.client.query(
      "SELECT password_hash, totp_secret_enc FROM platform_user WHERE id = $1",
      [staff.userId],
    );
    expect(rows[0].password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(rows[0].totp_secret_enc).toMatch(/^v1\./);
    const base32Secret = new URL(reply.body.otpauthUri as string).searchParams.get("secret");
    expect(rows[0].totp_secret_enc).not.toContain(base32Secret);
  });
});

describe("setup step 2: the first code", () => {
  it("refuses before the password step", async () => {
    const staff = await invited();
    const reply = await confirm(staff.token, "123456");
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({ message: "Set the password first" });
  });

  it("refuses a wrong code and leaves the link usable", async () => {
    const staff = await invited();
    const secret = secretOf((await setPassword(staff.token)).body.otpauthUri as string);
    const wrong = await confirm(staff.token, codeNow(secret, 5));
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ message: "The code is not correct" });
    expect((await confirm(staff.token, "12 34 5x")).status).toBe(400);
    expect((await confirm(staff.token, codeNow(secret))).status).toBe(204);
  });

  it("accepts the code with spaces, as apps show it", async () => {
    const staff = await invited();
    const secret = secretOf((await setPassword(staff.token)).body.otpauthUri as string);
    const code = codeNow(secret);
    expect((await confirm(staff.token, `${code.slice(0, 3)} ${code.slice(3)}`)).status).toBe(204);
  });

  it("counts wrong codes toward the per-IP limit (20 in 15 minutes)", async () => {
    const staff = await invited();
    const secret = secretOf((await setPassword(staff.token)).body.otpauthUri as string);
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      expect((await confirm(staff.token, codeNow(secret, 5), ip)).status).toBe(400);
    }
    const limited = await confirm(staff.token, codeNow(secret), ip);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ message: "Too many failed attempts. Try again in 15 minutes." });
    // the same IP cannot sign in either, and another IP can still finish setup
    expect((await t.post("/auth/sign-in", { username: "x", password: "y" }, { ip })).status).toBe(
      429,
    );
    t.clock.advance({ minutes: 15 });
    expect((await confirm(staff.token, codeNow(secret), ip)).status).toBe(204);
  });

  it("needs the admin app's Origin, like every POST", async () => {
    const staff = await invited();
    const reply = await t.request("POST", `/auth/setup/${staff.token}/password`, {
      body: { password: PASSWORD },
      origin: "https://evil.example",
    });
    expect(reply.status).toBe(403);
    expect((await info(staff.token)).body.step).toBe("password");
  });
});

describe("the owner's link (create-owner)", () => {
  it("finishes the owner's setup; a renewed link starts again from the password", async () => {
    const created = await createOwner(
      prisma,
      t.app.get(AuditWriter),
      { email: "owner@example.com", username: "owner", name: "The Owner" },
      t.clock.now(),
    );
    if (!created.ok) throw new Error(created.problem);
    expect((await setPassword(created.token)).status).toBe(200);

    // the owner lost the QR code: the link is renewed
    const renewed = await renewOwnerLink(prisma, t.app.get(AuditWriter), t.clock.now());
    if (!renewed.ok) throw new Error(renewed.problem);
    expect((await info(created.token)).status).toBe(404);
    expect((await info(renewed.token)).body).toEqual({
      username: "owner",
      name: "The Owner",
      step: "password",
    });

    const secret = secretOf((await setPassword(renewed.token)).body.otpauthUri as string);
    expect((await confirm(renewed.token, codeNow(secret))).status).toBe(204);
    const { rows } = await t.client.query(
      "SELECT u.status, r.code AS role FROM platform_user u JOIN platform_role r ON r.id = u.role_id WHERE u.username = 'owner'",
    );
    expect(rows).toEqual([{ status: "active", role: "owner" }]);
    expect((await renewOwnerLink(prisma, t.app.get(AuditWriter), t.clock.now())).ok).toBe(false);
  });
});
