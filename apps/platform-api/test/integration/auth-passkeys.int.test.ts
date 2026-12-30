import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PASSKEY_MESSAGES } from "../../src/modules/auth/passkeys/passkeys.service.js";
import { SoftwareAuthenticator } from "../software-authenticator.js";
import { ADMIN_ORIGIN, type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.18.50.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `passkeys-${(requestCounter += 1)}`;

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

/** Confirms a fresh 2FA code in this session (each code works once, so the clock moves). */
async function confirmMfa(staff: TestStaff, jar: Jar): Promise<void> {
  t.clock.advance({ seconds: 30 });
  const reply = await t.post("/auth/mfa", { code: staff.code() }, { cookies: jar });
  if (reply.status !== 204) throw new Error(`MFA confirm failed with ${reply.status}`);
}

async function ready(role: "owner" | "operator" | "support" | "billing" = "support") {
  const staff = await t.createStaff({ role });
  const jar = await signIn(staff);
  await confirmMfa(staff, jar);
  return { staff, jar };
}

const options = (jar: Jar) => t.post("/auth/passkeys/options", undefined, { cookies: jar });
const add = (jar: Jar, response: unknown, name = "Test laptop", requestId?: string) =>
  t.post("/auth/passkeys", { response, name }, { cookies: jar, requestId });
const list = (jar: Jar) => t.request("GET", "/auth/passkeys", { cookies: jar });
const remove = (jar: Jar, id: string, requestId?: string) =>
  t.request("DELETE", `/auth/passkeys/${id}`, { cookies: jar, requestId });

/** Options, then the device's answer, then the request that saves it. */
async function register(jar: Jar, device: SoftwareAuthenticator, name = "Test laptop") {
  const opts = await options(jar);
  expect(opts.status).toBe(200);
  return add(jar, device.register(opts.body as { challenge: string }), name);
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

async function passkeyCount(userId: string): Promise<number> {
  const { rows } = await t.client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM platform_passkey WHERE platform_user_id = $1",
    [userId],
  );
  return rows[0]!.n;
}

const FAILED = { error: { code: "passkey_failed", message: PASSKEY_MESSAGES.passkey_failed } };

describe("POST /auth/passkeys/options", () => {
  it("gives options for the admin app, with user verification required", async () => {
    const { staff, jar } = await ready();
    const reply = await options(jar);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      rp: { id: "localhost", name: "eSIM Platform" },
      user: { name: staff.username, displayName: staff.name },
      attestation: "none",
      timeout: 5 * 60_000,
      excludeCredentials: [],
      authenticatorSelection: { userVerification: "required" },
    });
    expect(reply.body.challenge).toMatch(/^[\w-]{43}$/);
  });

  it("lists the person's passkeys so the browser won't add the same one twice", async () => {
    const { jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    expect((await register(jar, device)).status).toBe(201);
    const reply = await options(jar);
    expect(reply.body.excludeCredentials).toEqual([
      expect.objectContaining({ id: device.credentialId }),
    ]);
  });

  it("needs a fresh 2FA code", async () => {
    const staff = await t.createStaff({ role: "billing" });
    const jar = await signIn(staff);
    const reply = await options(jar);
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: { code: "mfa_required" } });
  });

  it("refuses at 10 passkeys: 409 passkey_limit", async () => {
    const { staff, jar } = await ready();
    for (let i = 0; i < 10; i += 1) {
      await t.client.query(
        "INSERT INTO platform_passkey (platform_user_id, credential_id, public_key, name) VALUES ($1, $2, $3, $4)",
        [staff.id, randomBytes(16).toString("base64url"), randomBytes(65), `Made-up ${i}`],
      );
    }
    const reply = await options(jar);
    expect(reply.status).toBe(409);
    expect(reply.body).toEqual({
      error: { code: "passkey_limit", message: PASSKEY_MESSAGES.passkey_limit },
    });
  });
});

describe("POST /auth/passkeys", () => {
  it("saves a verified passkey and audits it without key material", async () => {
    const { staff, jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const opts = await options(jar);
    const challenge = opts.body.challenge as string;
    const requestId = newRequestId();
    const reply = await add(
      jar,
      device.register(opts.body as { challenge: string }),
      "  MacBook Touch ID ",
      requestId,
    );

    expect(reply.status).toBe(201);
    expect(reply.body).toEqual({
      id: expect.any(String),
      name: "MacBook Touch ID",
      createdAt: t.clock.now().toISOString(),
      lastUsedAt: null,
      flaggedAt: null,
    });

    const { rows } = await t.client.query(
      "SELECT credential_id, sign_count::int AS sign_count, length(public_key) > 0 AS has_key FROM platform_passkey WHERE id = $1",
      [reply.body.id],
    );
    expect(rows).toEqual([{ credential_id: device.credentialId, sign_count: 0, has_key: true }]);

    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.passkey.added"]);
    expect(audit[0]?.platform_user_id).toBe(staff.id);
    expect(audit[0]?.details).toMatchObject({
      actor: "staff",
      credentialId: device.credentialId,
      name: "MacBook Touch ID",
    });
    expect(JSON.stringify(audit[0]?.details)).not.toContain(challenge);
  });

  it("refuses a device that didn't verify the user (PIN or biometrics)", async () => {
    const { staff, jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const opts = await options(jar);
    const requestId = newRequestId();
    const reply = await add(
      jar,
      device.register(opts.body as { challenge: string }, { userVerified: false }),
      "No PIN",
      requestId,
    );
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual(FAILED);
    expect(await passkeyCount(staff.id)).toBe(0);
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.passkey.failed"]);
    expect(audit[0]?.details).toMatchObject({ step: "register", reason: "verification" });
  });

  it("refuses an answer from another origin or for another RP ID", async () => {
    const { staff, jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    let opts = await options(jar);
    const otherOrigin = device.register(opts.body as { challenge: string }, {
      origin: "http://localhost:3999",
    });
    expect((await add(jar, otherOrigin)).body).toEqual(FAILED);
    opts = await options(jar);
    const otherRp = device.register(opts.body as { challenge: string }, {
      rpId: "admin.example.com",
    });
    expect((await add(jar, otherRp)).body).toEqual(FAILED);
    expect(await passkeyCount(staff.id)).toBe(0);
  });

  it("a challenge works once", async () => {
    const { staff, jar } = await ready();
    const opts = await options(jar);
    const first = new SoftwareAuthenticator(ADMIN_ORIGIN);
    expect((await add(jar, first.register(opts.body as { challenge: string }))).status).toBe(201);

    const second = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const requestId = newRequestId();
    const reply = await add(
      jar,
      second.register(opts.body as { challenge: string }),
      "Again",
      requestId,
    );
    expect(reply.body).toEqual(FAILED);
    expect((await auditRows(requestId))[0]?.details).toMatchObject({ reason: "challenge" });
    expect(await passkeyCount(staff.id)).toBe(1);
  });

  it("a challenge lasts 5 minutes", async () => {
    const { staff, jar } = await ready();
    const opts = await options(jar);
    t.clock.advance({ minutes: 5 });
    await confirmMfa(staff, jar);
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    expect((await add(jar, device.register(opts.body as { challenge: string }))).body).toEqual(
      FAILED,
    );
  });

  it("another person's challenge doesn't work", async () => {
    const alice = await ready();
    const bob = await ready();
    const aliceOptions = await options(alice.jar);
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const reply = await add(bob.jar, device.register(aliceOptions.body as { challenge: string }));
    expect(reply.body).toEqual(FAILED);
    expect(await passkeyCount(bob.staff.id)).toBe(0);
  });

  it("the same passkey twice: 409 passkey_exists", async () => {
    const { jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    expect((await register(jar, device)).status).toBe(201);
    const again = await register(jar, device, "Same one");
    expect(again.status).toBe(409);
    expect(again.body).toEqual({
      error: { code: "passkey_exists", message: PASSKEY_MESSAGES.passkey_exists },
    });
  });

  it("names are 1 to 100 characters", async () => {
    const { jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    for (const name of ["   ", "x".repeat(101)]) {
      const opts = await options(jar);
      const reply = await add(jar, device.register(opts.body as { challenge: string }), name);
      expect(reply.status).toBe(422);
      expect(reply.body.error).toMatchObject({ code: "invalid_input" });
    }
    expect((await register(jar, device, "x".repeat(100))).status).toBe(201);
  });
});

describe("GET /auth/passkeys", () => {
  it("lists only the person's own passkeys, oldest first, with no key material", async () => {
    const { jar } = await ready();
    const other = await ready();
    await register(other.jar, new SoftwareAuthenticator(ADMIN_ORIGIN), "Not yours");
    await register(jar, new SoftwareAuthenticator(ADMIN_ORIGIN), "First");
    t.clock.advance({ seconds: 1 });
    await register(jar, new SoftwareAuthenticator(ADMIN_ORIGIN), "Second");

    const reply = await list(jar);
    expect(reply.status).toBe(200);
    const passkeys = reply.body.passkeys as Record<string, unknown>[];
    expect(passkeys.map((p) => p.name)).toEqual(["First", "Second"]);
    expect(Object.keys(passkeys[0]!).sort()).toEqual(
      ["createdAt", "flaggedAt", "id", "lastUsedAt", "name"].sort(),
    );
  });

  it("shows when a passkey is flagged", async () => {
    const { staff, jar } = await ready();
    await register(jar, new SoftwareAuthenticator(ADMIN_ORIGIN));
    const flaggedAt = new Date("2027-01-01T10:00:00.000Z");
    await t.client.query(
      "UPDATE platform_passkey SET counter_mismatch_at = $2 WHERE platform_user_id = $1",
      [staff.id, flaggedAt],
    );
    const passkeys = (await list(jar)).body.passkeys as Record<string, unknown>[];
    expect(passkeys[0]?.flaggedAt).toBe(flaggedAt.toISOString());
  });

  it("needs no fresh 2FA code, only a session", async () => {
    const staff = await t.createStaff();
    expect((await list(await signIn(staff))).status).toBe(200);
    expect((await t.request("GET", "/auth/passkeys")).status).toBe(401);
  });
});

describe("DELETE /auth/passkeys/{id}", () => {
  it("removes one of the person's own passkeys and audits it", async () => {
    const { staff, jar } = await ready();
    const device = new SoftwareAuthenticator(ADMIN_ORIGIN);
    const added = await register(jar, device, "Old phone");
    const requestId = newRequestId();
    expect((await remove(jar, added.body.id as string, requestId)).status).toBe(204);
    expect(await passkeyCount(staff.id)).toBe(0);
    const audit = await auditRows(requestId);
    expect(audit.map((row) => row.action)).toEqual(["auth.passkey.removed"]);
    expect(audit[0]?.platform_user_id).toBe(staff.id);
    expect(audit[0]?.details).toMatchObject({
      credentialId: device.credentialId,
      name: "Old phone",
    });
  });

  it("someone else's passkey, an unknown id or not an id: 404, and nothing is removed", async () => {
    const mine = await ready();
    const theirs = await ready();
    const added = await register(theirs.jar, new SoftwareAuthenticator(ADMIN_ORIGIN));
    for (const id of [added.body.id as string, "00000000-0000-7000-8000-000000000000", "x"]) {
      const reply = await remove(mine.jar, id);
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual({
        error: { code: "not_found", message: PASSKEY_MESSAGES.notFound },
      });
    }
    expect(await passkeyCount(theirs.staff.id)).toBe(1);
  });

  it("needs a fresh 2FA code", async () => {
    const { staff, jar } = await ready();
    const added = await register(jar, new SoftwareAuthenticator(ADMIN_ORIGIN));
    t.clock.advance({ minutes: 5, seconds: 1 });
    const reply = await remove(jar, added.body.id as string);
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: { code: "mfa_required" } });
    expect(await passkeyCount(staff.id)).toBe(1);
  });
});
