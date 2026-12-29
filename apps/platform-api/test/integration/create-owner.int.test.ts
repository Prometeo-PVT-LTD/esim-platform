import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CREATE_OWNER_EXIT, runCreateOwner } from "../../src/modules/auth/create-owner-command.js";
import { hashToken } from "../../src/modules/auth/random-token.js";
import { FakeClock } from "../fake-clock.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let client: pg.Client;
let folder: TempSecretFolder;
let env: NodeJS.ProcessEnv;
const clock = new FakeClock();

const OWNER = ["--email", "owner@example.com", "--username", "owner", "--name", "The Owner"];

beforeAll(async () => {
  db = await createTestDatabase();
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
  folder = new TempSecretFolder();
  env = {
    ...TEST_VALUES,
    ...folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url }),
  };
});

afterAll(async () => {
  await client?.end();
  folder?.remove();
  await db?.drop();
});

beforeEach(async () => {
  await client.query("DELETE FROM platform_invite");
  await client.query("DELETE FROM platform_user");
});

/** Runs the command with captured output. */
async function run(argv: string[], runEnv: NodeJS.ProcessEnv = env) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCreateOwner(
    argv,
    runEnv,
    { out: (line) => out.push(line), err: (line) => err.push(line) },
    clock,
  );
  return { code, out, err, link: out.at(-1) ?? "" };
}

const tokenOf = (link: string) => link.split("/setup/")[1] as string;

async function owners() {
  const { rows } = await client.query<{
    id: string;
    username: string;
    email: string;
    name: string;
    status: string;
    password_hash: string | null;
    totp_secret_enc: string | null;
  }>(
    "SELECT u.id, u.username, u.email, u.name, u.status, u.password_hash, u.totp_secret_enc FROM platform_user u JOIN platform_role r ON r.id = u.role_id WHERE r.code = 'owner' ORDER BY u.created_at",
  );
  return rows;
}

async function invites() {
  const { rows } = await client.query<{
    email: string;
    token_hash: string;
    invited_by: string | null;
    role: string;
    created_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
    accepted_at: Date | null;
  }>(
    "SELECT i.email, i.token_hash, i.invited_by, r.code AS role, i.created_at, i.expires_at, i.revoked_at, i.accepted_at FROM platform_invite i JOIN platform_role r ON r.id = i.role_id ORDER BY i.created_at, i.id",
  );
  return rows;
}

describe("create-owner", () => {
  it("creates the owner as invited and prints a 24-hour setup link", async () => {
    const result = await run(OWNER);
    expect(result.code).toBe(CREATE_OWNER_EXIT.done);
    expect(result.err).toEqual([]);
    expect(result.link).toMatch(/^http:\/\/localhost:3100\/setup\/[\w-]{43}$/);

    const [owner, ...others] = await owners();
    expect(others).toEqual([]);
    expect(owner).toMatchObject({
      username: "owner",
      email: "owner@example.com",
      name: "The Owner",
      status: "invited",
      password_hash: null,
      totp_secret_enc: null,
    });

    const [invite] = await invites();
    expect(invite).toMatchObject({ email: "owner@example.com", role: "owner", invited_by: null });
    // only the hash of the token is stored
    expect(invite?.token_hash).toBe(hashToken(tokenOf(result.link)));
    expect(invite?.token_hash).not.toContain(tokenOf(result.link));
    expect(invite?.expires_at.getTime()).toBe(clock.now().getTime() + 24 * 3_600_000);
  });

  it.each(["invited", "active", "locked"])("refuses while an owner is %s", async (status) => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = $1", [status]);
    const result = await run([
      "--email",
      "second@example.com",
      "--username",
      "second",
      "--name",
      "Second",
    ]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.out).toEqual([]);
    expect(result.err.join("\n")).toContain("An owner already exists");
    expect(await owners()).toHaveLength(1);
  });

  it("creates a new owner when the only owner is disabled", async () => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = 'disabled'");
    const result = await run([
      "--email",
      "second@example.com",
      "--username",
      "second",
      "--name",
      "Second",
    ]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.done);
    expect((await owners()).map((o) => o.status)).toEqual(["disabled", "invited"]);
  });

  it("refuses an email or username already in use (case ignored)", async () => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = 'disabled'");
    const result = await run([
      "--email",
      "OWNER@example.com",
      "--username",
      "other",
      "--name",
      "Other",
    ]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.err).toEqual(["That email or username is already used by a staff member."]);
    expect(await invites()).toHaveLength(1);
  });

  it("creates only one owner when run twice at the same moment", async () => {
    const results = await Promise.all([
      run(OWNER),
      run(["--email", "twin@example.com", "--username", "twin", "--name", "Twin"]),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(await owners()).toHaveLength(1);
  });

  it("refuses wrong options without touching the database", async () => {
    const result = await run(["--email", "not-an-email", "--username", "owner"]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.err.slice(0, 2)).toEqual([
      "--email is not a valid email address",
      "--name is missing",
    ]);
    expect(result.err.at(-1)).toContain("Usage:");
    expect(await owners()).toEqual([]);
  });

  it("stops with exit 2 when the settings are wrong, naming only the variable", async () => {
    const result = await run(OWNER, { ...env, ADMIN_APP_ORIGIN: undefined });
    expect(result.code).toBe(CREATE_OWNER_EXIT.couldNotRun);
    expect(result.err.join("\n")).toContain("ADMIN_APP_ORIGIN");
  });

  it("stops with exit 2 when the database cannot be reached, without printing its address", async () => {
    const offline = new TempSecretFolder();
    const url = "postgresql://made-up-user:made-up-password@127.0.0.1:1/made_up";
    try {
      const result = await run(OWNER, {
        ...TEST_VALUES,
        ...offline.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: url }),
      });
      expect(result.code).toBe(CREATE_OWNER_EXIT.couldNotRun);
      expect(result.err.join("\n")).toMatch(/^The command could not run\. Database error: \w+$/);
      expect(result.err.join("\n")).not.toContain("made-up");
    } finally {
      offline.remove();
    }
  });
});

describe("create-owner --renew-link", () => {
  it("revokes the old link, clears an unfinished password and 2FA, and prints a new link", async () => {
    const first = await run(OWNER);
    await client.query(
      "UPDATE platform_user SET password_hash = 'made-up-hash', totp_secret_enc = 'made-up', totp_last_used_step = 5",
    );
    clock.advance({ hours: 30 });

    const renewed = await run(["--renew-link"]);
    expect(renewed.code).toBe(CREATE_OWNER_EXIT.done);
    expect(renewed.link).not.toBe(first.link);
    expect(renewed.link).toMatch(/^http:\/\/localhost:3100\/setup\/[\w-]{43}$/);

    const [old, current] = await invites();
    expect(old?.token_hash).toBe(hashToken(tokenOf(first.link)));
    expect(old?.revoked_at?.toISOString()).toBe(clock.now().toISOString());
    expect(current?.token_hash).toBe(hashToken(tokenOf(renewed.link)));
    expect(current).toMatchObject({ revoked_at: null, invited_by: null, role: "owner" });
    expect(current?.expires_at.getTime()).toBe(clock.now().getTime() + 24 * 3_600_000);

    const { rows } = await client.query(
      "SELECT status, password_hash, totp_secret_enc, totp_last_used_step FROM platform_user",
    );
    expect(rows).toEqual([
      { status: "invited", password_hash: null, totp_secret_enc: null, totp_last_used_step: null },
    ]);
  });

  it("refuses when there is no owner", async () => {
    const result = await run(["--renew-link"]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.err).toEqual([
      "There is no owner yet. Create one with --email, --username and --name.",
    ]);
  });

  it.each(["active", "locked"])("refuses when the owner is %s", async (status) => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = $1", [status]);
    const result = await run(["--renew-link"]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.err[0]).toContain("already finished setting up");
    expect((await invites()).every((i) => i.revoked_at === null)).toBe(true);
  });

  it("refuses when more than one owner is not disabled", async () => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = 'disabled'");
    await run(["--email", "second@example.com", "--username", "second", "--name", "Second"]);
    await client.query("UPDATE platform_user SET status = 'invited'");
    const result = await run(["--renew-link"]);
    expect(result.code).toBe(CREATE_OWNER_EXIT.refused);
    expect(result.err).toEqual(["There is more than one owner, so the link is not renewed here."]);
  });

  it("ignores a disabled owner", async () => {
    await run(OWNER);
    await client.query("UPDATE platform_user SET status = 'disabled'");
    await run(["--email", "second@example.com", "--username", "second", "--name", "Second"]);
    expect((await run(["--renew-link"])).code).toBe(CREATE_OWNER_EXIT.done);
  });
});
