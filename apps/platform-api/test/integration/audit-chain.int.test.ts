import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit-chain.js";
import { computeAuditHash } from "../../src/modules/audit/audit-hash.js";
import { auditVerify } from "../../src/modules/audit/audit-verify-command.js";
import { type AppendedAuditRow, AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { TempSecretFolder } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let folder: TempSecretFolder;
let prisma: PrismaService;
let writer: AuditWriter;
let client: pg.Client;
/** The 5 rows every test starts with, in chain order. */
let rows: AppendedAuditRow[];

beforeAll(async () => {
  db = await createTestDatabase();
  folder = new TempSecretFolder();
  prisma = new PrismaService(db.url);
  writer = new AuditWriter(prisma);
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
  await client.query(
    `INSERT INTO platform_user (username, email, name, role_id)
     SELECT 'owner', 'owner@example.com', 'Owner', id FROM platform_role WHERE code = 'owner'`,
  );
});

afterAll(async () => {
  await client?.end();
  await prisma?.$disconnect();
  folder?.remove();
  await db?.drop();
});

/**
 * Changes the table the way someone with full database access could: with the append-only
 * trigger off. Only for this throwaway database; the trigger is always turned on again.
 */
async function tamper(sql: string, values: unknown[] = []): Promise<void> {
  await client.query("ALTER TABLE platform_audit_event DISABLE TRIGGER USER");
  try {
    await client.query(sql, values);
  } finally {
    await client.query("ALTER TABLE platform_audit_event ENABLE TRIGGER USER");
  }
}

beforeEach(async () => {
  await tamper("TRUNCATE platform_audit_event");
  rows = [];
  for (let n = 1; n <= 5; n += 1) {
    rows.push(
      await writer.appendAlone({
        actor: { type: "system" },
        tenantId: null,
        action: "test.event",
        requestId: `req-${n}`,
        details: { n, note: "made-up-detail", before: { list: [n, { a: 1 }] } },
      }),
    );
  }
});

const broken = (position: number, problem: "link" | "content") => ({
  ok: false,
  rowId: rows[position - 1]!.id,
  position,
  problem,
});

describe("verifyAuditChain", () => {
  it("accepts a good chain and gives the latest hash", async () => {
    expect(await verifyAuditChain(prisma)).toEqual({
      ok: true,
      rows: 5,
      latestHash: rows[4]!.hash,
    });
  });

  it.each([1, 2, 4, 5, 6])("gives the same answer in batches of %i", async (size) => {
    expect(await verifyAuditChain(prisma, size)).toMatchObject({ ok: true, rows: 5 });
    await tamper("DELETE FROM platform_audit_event WHERE id = $1", [rows[2]!.id]);
    expect(await verifyAuditChain(prisma, size)).toEqual({
      ...broken(4, "link"),
      position: 3,
    });
  });

  it("accepts an empty log", async () => {
    await tamper("TRUNCATE platform_audit_event");
    expect(await verifyAuditChain(prisma)).toEqual({ ok: true, rows: 0, latestHash: null });
  });

  it.each([
    ["action", "action = 'test.other'"],
    ["the actor, from system to unknown", `details = details || '{"actor": "unknown"}'`],
    ["a nested detail", "details = jsonb_set(details, '{before,list,1,a}', '2')"],
    ["details, to empty", "details = NULL"],
    ["details, to a number too large to read", `details = '{"n": 1e400}'`],
    ["request_id", "request_id = NULL"],
    ["platform_user_id", "platform_user_id = (SELECT id FROM platform_user)"],
    ["the time, by 1 microsecond", "created_at = created_at + interval '1 microsecond'"],
    ["the hash", "hash = repeat('a', 64)"],
  ])("finds a changed row: %s", async (_case, change) => {
    await tamper(`UPDATE platform_audit_event SET ${change} WHERE id = $1`, [rows[2]!.id]);
    expect(await verifyAuditChain(prisma)).toEqual(broken(3, "content"));
  });

  it("finds a changed row that was given a new, matching hash", async () => {
    const row = { ...rows[2]!, action: "test.other" };
    await tamper("UPDATE platform_audit_event SET action = $2, hash = $3 WHERE id = $1", [
      row.id,
      row.action,
      computeAuditHash(row.prev_hash, row),
    ]);
    expect(await verifyAuditChain(prisma)).toEqual(broken(4, "link"));
  });

  it("finds a missing first row", async () => {
    await tamper("DELETE FROM platform_audit_event WHERE id = $1", [rows[0]!.id]);
    expect(await verifyAuditChain(prisma)).toEqual({ ...broken(2, "link"), position: 1 });
  });

  it("finds two rows that changed places", async () => {
    await tamper(
      `UPDATE platform_audit_event
       SET created_at = CASE id WHEN $1::uuid THEN $4::timestamptz ELSE $3::timestamptz END
       WHERE id IN ($1::uuid, $2::uuid)`,
      [rows[1]!.id, rows[2]!.id, rows[1]!.created_at, rows[2]!.created_at],
    );
    expect(await verifyAuditChain(prisma)).toEqual({ ...broken(3, "link"), position: 2 });
  });

  it("finds a row that was added without the writer", async () => {
    const { rows: added } = await client.query<{ id: string }>(
      // The time is set just after the last row, not left to the database's clock: the
      // writer stamps rows with the app's clock, and the two can differ by milliseconds.
      `INSERT INTO platform_audit_event (action, hash, created_at)
       VALUES ('test.event', 'x', $1::timestamptz + interval '1 millisecond')
       RETURNING id::text`,
      [rows[4]!.created_at],
    );
    expect(await verifyAuditChain(prisma)).toEqual({
      ok: false,
      rowId: added[0]!.id,
      position: 6,
      problem: "link",
    });
  });

  // A known limit: only a copy of the latest hash kept outside the database shows this.
  it("does not find a removed last row, but the latest hash is different", async () => {
    await tamper("DELETE FROM platform_audit_event WHERE id = $1", [rows[4]!.id]);
    expect(await verifyAuditChain(prisma)).toEqual({
      ok: true,
      rows: 4,
      latestHash: rows[3]!.hash,
    });
  });
});

describe("the audit-verify command", () => {
  async function run(urlFile: string | undefined) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await auditVerify(urlFile, {
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out, err };
  }
  const urlFile = () => folder.write("database_url", `${db.url}\n`);

  it("exits with 0 and prints only the latest hash when the chain is good", async () => {
    expect(await run(urlFile())).toEqual({ code: 0, out: [rows[4]!.hash], err: [] });
  });

  it("exits with 0 when the log is empty", async () => {
    await tamper("TRUNCATE platform_audit_event");
    expect(await run(urlFile())).toEqual({ code: 0, out: ["The audit log is empty."], err: [] });
  });

  it("exits with 1 and names the broken row, without its details", async () => {
    await tamper("UPDATE platform_audit_event SET action = 'test.other' WHERE id = $1", [
      rows[1]!.id,
    ]);
    const { code, out, err } = await run(urlFile());
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(`row 2, id ${rows[1]!.id}`);
    expect(err[0]).not.toMatch(/made-up|req-|test\./);
  });

  it.each([
    ["the setting is missing", () => undefined],
    ["the file does not exist", () => `${folder.dir}/no-such-file`],
    ["the file does not hold a URL", () => folder.write("wrong", "made-up-secret")],
    [
      "the database cannot be reached",
      () => folder.write("closed", "postgresql://made-up-user:made-up-secret@127.0.0.1:1/x"),
    ],
  ])("exits with 2 when %s, without printing the URL", async (_case, file) => {
    const { code, out, err } = await run(file());
    expect(code).toBe(2);
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^The audit check could not run\. /);
    expect(err[0]).not.toContain("made-up");
  });
});
