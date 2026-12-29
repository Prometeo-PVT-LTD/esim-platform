import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit-chain.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { createOwner, renewOwnerLink } from "../../src/modules/auth/create-owner-command.js";
import { inviteStaff } from "../../src/modules/auth/invites.js";
import { totpCode, totpStep } from "../../src/modules/auth/totp.js";
import { type AuthApp, type RequestOptions, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.0.${(ipCounter += 1)}`;
const AGENT = "made-up-browser/1.0";
/** Everything secret the tests sent, checked against every audit row at the end. */
const sentSecrets: string[] = [];

beforeAll(async () => {
  t = await startAuthApp();
});

afterAll(async () => {
  await t?.close();
});

interface Row {
  action: string;
  platform_user_id: string | null;
  request_id: string | null;
  details: Record<string, unknown>;
}

async function rowsOf(requestId: string): Promise<Row[]> {
  const { rows } = await t.client.query<Row>(
    "SELECT action, platform_user_id, request_id, details FROM platform_audit_event WHERE request_id = $1 ORDER BY created_at, id",
    [requestId],
  );
  return rows;
}

/** A request with its own request id; returns the reply and the audit rows it wrote. */
async function call(method: string, path: string, options: RequestOptions = {}) {
  const requestId = randomUUID();
  const reply = await t.request(method, path, {
    ...options,
    requestId,
    headers: { "user-agent": AGENT },
  });
  return { reply, rows: await rowsOf(requestId) };
}

const passwordStep = (username: string, password: string, ip: string) => {
  sentSecrets.push(password);
  return call("POST", "/auth/sign-in", { body: { username, password }, ip });
};

const codeStep = (mfaToken: string, code: string, ip: string) => {
  sentSecrets.push(mfaToken);
  return call("POST", "/auth/sign-in/code", { body: { mfaToken, code }, ip });
};

async function signIn(staff: TestStaff) {
  const ip = newIp();
  const first = await passwordStep(staff.username, staff.password, ip);
  const done = await codeStep(first.reply.body.mfaToken as string, staff.code(), ip);
  expect(done.reply.status).toBe(200);
  sentSecrets.push(
    done.reply.cookies.platform_access ?? "",
    done.reply.cookies.platform_refresh ?? "",
  );
  const jar = done.reply.cookies;
  return {
    jar,
    sessionId: (jar.platform_refresh as string).split(".")[0] as string,
    ip,
    done,
    first,
  };
}

const context = (ip: string) => ({ ip, userAgent: AGENT });

describe("sign-in events", () => {
  it("a full sign-in: one auth.sign_in.succeeded row, on the code step", async () => {
    const staff = await t.createStaff();
    const { first, done, sessionId, ip } = await signIn(staff);
    expect(first.rows).toEqual([]);
    expect(done.rows).toEqual([
      {
        action: "auth.sign_in.succeeded",
        platform_user_id: staff.id,
        request_id: expect.any(String),
        details: { actor: "staff", sessionId, ...context(ip) },
      },
    ]);
  });

  it("an unknown username: no staff id, and nothing typed is stored", async () => {
    const ip = newIp();
    const typed = "made-up-unknown-username";
    const { reply, rows } = await passwordStep(typed, "made-up-typed-password", ip);
    expect(reply.body).toEqual({ message: "Sign-in failed" });
    expect(rows).toEqual([
      {
        action: "auth.sign_in.failed",
        platform_user_id: null,
        request_id: expect.any(String),
        details: { actor: "unknown", reason: "unknown_user", ...context(ip) },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(typed);
  });

  it.each([
    ["wrong_password", "active", true],
    ["disabled", "disabled", false],
    ["invited", "invited", false],
    ["locked", "locked", false],
  ] as const)("reason %s, with the staff member's id", async (reason, status, wrongPassword) => {
    const staff = await t.createStaff({ status });
    if (status === "locked") {
      await t.client.query("UPDATE platform_user SET locked_until = $1 WHERE id = $2", [
        new Date(t.clock.now().getTime() + 600_000),
        staff.id,
      ]);
    }
    const ip = newIp();
    const password = wrongPassword ? "made-up-wrong-password" : staff.password;
    const { reply, rows } = await passwordStep(staff.username, password, ip);
    expect(reply.body).toEqual({ message: "Sign-in failed" });
    expect(rows).toEqual([
      expect.objectContaining({
        action: "auth.sign_in.failed",
        platform_user_id: staff.id,
        details: { actor: "staff", reason, ...context(ip) },
      }),
    ]);
  });

  it("code step failures are auth.mfa.failed", async () => {
    const staff = await t.createStaff();
    const ip = newIp();
    const first = await passwordStep(staff.username, staff.password, ip);
    const wrong = await codeStep(first.reply.body.mfaToken as string, staff.code(5), ip);
    expect(wrong.rows).toEqual([
      expect.objectContaining({
        action: "auth.mfa.failed",
        platform_user_id: staff.id,
        details: { actor: "staff", reason: "wrong_code", ...context(ip) },
      }),
    ]);
    const madeUp = await codeStep("made-up-mfa-token", "123456", ip);
    expect(madeUp.rows).toEqual([
      expect.objectContaining({
        action: "auth.mfa.failed",
        platform_user_id: null,
        details: { actor: "unknown", reason: "mfa_token_invalid", ...context(ip) },
      }),
    ]);
  });

  it("the 5th failure: failed, auth.locked and one auth.session.revoked per open session, in one go", async () => {
    const staff = await t.createStaff();
    const { sessionId } = await signIn(staff);
    const ip = newIp();
    for (let i = 0; i < 4; i += 1) {
      const { rows } = await passwordStep(staff.username, "made-up-wrong-password", ip);
      expect(rows.map((r) => r.action)).toEqual(["auth.sign_in.failed"]);
    }
    const fifth = await passwordStep(staff.username, "made-up-wrong-password", ip);
    expect(fifth.rows).toEqual([
      expect.objectContaining({
        action: "auth.sign_in.failed",
        details: { actor: "staff", reason: "wrong_password", ...context(ip) },
      }),
      expect.objectContaining({
        action: "auth.locked",
        platform_user_id: staff.id,
        details: {
          actor: "staff",
          failedLoginCount: 5,
          lockedUntil: new Date(t.clock.now().getTime() + 15 * 60_000).toISOString(),
          ...context(ip),
        },
      }),
      expect.objectContaining({
        action: "auth.session.revoked",
        platform_user_id: staff.id,
        details: { actor: "staff", sessionId, reason: "locked", ...context(ip) },
      }),
    ]);
  });

  it("auth.rate_limited once per IP per 15 minutes", async () => {
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) await passwordStep("made-up-nobody", "made-up-x", ip);
    const first = await passwordStep("made-up-nobody", "made-up-x", ip);
    expect(first.reply.status).toBe(429);
    expect(first.rows).toEqual([
      expect.objectContaining({
        action: "auth.rate_limited",
        platform_user_id: null,
        details: { actor: "unknown", ...context(ip) },
      }),
    ]);
    expect((await passwordStep("made-up-nobody", "made-up-x", ip)).rows).toEqual([]);
  });
});

describe("session events", () => {
  it("auth.signed_out, only for a session that was still open", async () => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    const ip = newIp();
    const out = await call("POST", "/auth/sign-out", { cookies: jar, ip });
    expect(out.rows).toEqual([
      expect.objectContaining({
        action: "auth.signed_out",
        platform_user_id: staff.id,
        details: { actor: "staff", sessionId, ...context(ip) },
      }),
    ]);
    expect((await call("POST", "/auth/sign-out", { cookies: jar, ip })).rows).toEqual([]);
  });

  it.each([
    ["reused", async () => {}],
    ["idle", async () => t.clock.advance({ minutes: 31 })],
    [
      "user_inactive",
      async (id: string) => {
        await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [id]);
      },
    ],
  ] as const)("auth.session.revoked with reason %s", async (reason, before) => {
    const staff = await t.createStaff();
    const { jar, sessionId } = await signIn(staff);
    let cookies = jar;
    if (reason === "reused") {
      const renewed = await call("POST", "/auth/refresh", { cookies: jar });
      expect(renewed.rows).toEqual([]);
      sentSecrets.push(renewed.reply.cookies.platform_refresh ?? "");
    } else {
      await before(staff.id);
    }
    const ip = newIp();
    const refused = await call("POST", "/auth/refresh", { cookies, ip });
    expect(refused.reply.status).toBe(401);
    expect(refused.rows).toEqual([
      expect.objectContaining({
        action: "auth.session.revoked",
        platform_user_id: staff.id,
        details: { actor: "staff", sessionId, reason, ...context(ip) },
      }),
    ]);
    // already ended: no second row
    cookies = jar;
    expect((await call("POST", "/auth/refresh", { cookies, ip })).rows).toEqual([]);
  });

  it("auth.session.revoked with reason expired, after 12 hours", async () => {
    const staff = await t.createStaff();
    const signedIn = await signIn(staff);
    let jar = signedIn.jar;
    // refreshes up to 11 h 45 min, then the next one falls at exactly 12 hours
    for (let i = 0; i < 47; i += 1) {
      t.clock.advance({ minutes: 15 });
      jar = (await call("POST", "/auth/refresh", { cookies: jar })).reply.cookies;
    }
    t.clock.advance({ minutes: 15 });
    const refused = await call("POST", "/auth/refresh", { cookies: jar });
    expect(refused.rows.map((r) => [r.action, r.details.reason])).toEqual([
      ["auth.session.revoked", "expired"],
    ]);
  });
});

describe("owner and setup events", () => {
  it("auth.owner.created, auth.owner.link_renewed (system) and auth.setup.completed (staff)", async () => {
    const prisma = t.app.get(PrismaService);
    const audit = t.app.get(AuditWriter);
    const created = await createOwner(
      prisma,
      audit,
      { email: "owner@example.com", username: "owner", name: "The Owner" },
      t.clock.now(),
    );
    const renewed = await renewOwnerLink(prisma, audit, t.clock.now());
    if (!created.ok || !renewed.ok) throw new Error("the owner was not created");
    sentSecrets.push(created.token, renewed.token);
    const owner = await prisma.platformUser.findUniqueOrThrow({ where: { username: "owner" } });

    const { rows } = await t.client.query<Row>(
      "SELECT action, platform_user_id, request_id, details FROM platform_audit_event WHERE action LIKE 'auth.owner.%' ORDER BY created_at",
    );
    expect(rows).toEqual([
      {
        action: "auth.owner.created",
        platform_user_id: null,
        request_id: null,
        details: { actor: "system", userId: owner.id },
      },
      {
        action: "auth.owner.link_renewed",
        platform_user_id: null,
        request_id: null,
        details: { actor: "system", userId: owner.id, revokedInvites: 1 },
      },
    ]);

    const password = "made-up-setup-password";
    sentSecrets.push(password);
    const step1 = await call("POST", `/auth/setup/${renewed.token}/password`, {
      body: { password },
    });
    expect(step1.rows).toEqual([]);
    const secretText = new URL(step1.reply.body.otpauthUri as string).searchParams.get("secret");
    sentSecrets.push(secretText ?? "");
    const secret = base32Decode(secretText ?? "");
    const ip = newIp();
    const step2 = await call("POST", `/auth/setup/${renewed.token}/totp`, {
      body: { code: totpCode(secret, totpStep(t.clock.now())) },
      ip,
    });
    expect(step2.reply.status).toBe(204);
    const invite = await prisma.platformInvite.findFirstOrThrow({
      where: { email: "owner@example.com", acceptedAt: { not: null } },
    });
    expect(step2.rows).toEqual([
      expect.objectContaining({
        action: "auth.setup.completed",
        platform_user_id: owner.id,
        details: { actor: "staff", inviteId: invite.id, ...context(ip) },
      }),
    ]);
  });

  it("auth.rate_limited from the setup link too", async () => {
    const prisma = t.app.get(PrismaService);
    const role = await prisma.platformRole.findUniqueOrThrow({ where: { code: "operator" } });
    const { token } = await prisma.$transaction((tx) =>
      inviteStaff(
        tx,
        {
          email: "limited@example.com",
          username: "limited",
          name: "Limited",
          roleId: role.id,
          invitedById: null,
        },
        t.clock.now(),
      ),
    );
    sentSecrets.push(token);
    await t.post(`/auth/setup/${token}/password`, { password: "made-up-setup-password" });
    const ip = newIp();
    for (let i = 0; i < 20; i += 1) {
      const wrong = await call("POST", `/auth/setup/${token}/totp`, {
        body: { code: "000000" },
        ip,
      });
      expect(wrong.rows).toEqual([]);
    }
    const limited = await call("POST", `/auth/setup/${token}/totp`, {
      body: { code: "000000" },
      ip,
    });
    expect(limited.reply.status).toBe(429);
    expect(limited.rows.map((r) => r.action)).toEqual(["auth.rate_limited"]);
  });
});

describe("the whole log", () => {
  it("holds no password, token, cookie or 2FA secret, and its hash chain is intact", async () => {
    const { rows } = await t.client.query<{ all: string }>(
      "SELECT coalesce(string_agg(details::text, '\n'), '') AS all FROM platform_audit_event",
    );
    const all = rows[0]?.all ?? "";
    expect(all.length).toBeGreaterThan(0);
    for (const secret of sentSecrets.filter((value) => value.length >= 8)) {
      expect(all).not.toContain(secret);
    }
    expect(all).not.toMatch(/made-up-(unknown-username|nobody)/);
    const chain = await verifyAuditChain(t.app.get(PrismaService));
    expect(chain.ok).toBe(true);
  });
});

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(text: string): Buffer {
  let bits = "";
  for (const char of text) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
}
