import { Test } from "@nestjs/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { loadSettings } from "../../src/core/startup.js";
import { type AuditRow, computeAuditHash } from "../../src/modules/audit/audit-hash.js";
import { type AuditEventInput, AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { AuditDetails, JsonObject } from "../../src/modules/audit/redact-details.js";
import { WorkerModule } from "../../src/worker.module.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let prisma: PrismaService;
let writer: AuditWriter;
let client: pg.Client;
let staffId: string;
let tenantId: string;

beforeAll(async () => {
  db = await createTestDatabase();
  prisma = new PrismaService(db.url);
  writer = new AuditWriter(prisma);
  client = new pg.Client({ connectionString: db.url });
  await client.connect();

  const staff = await client.query<{ id: string }>(
    `INSERT INTO platform_user (username, email, name, role_id)
     SELECT 'owner', 'owner@example.com', 'Owner', id FROM platform_role WHERE code = 'owner'
     RETURNING id::text`,
  );
  staffId = staff.rows[0]!.id;
  const tenant = await client.query<{ id: string }>(
    `INSERT INTO tenant (name, slug, owner_name, owner_email, created_by)
     VALUES ('Test', 'enigma', 'Owner', 'owner@example.com', $1) RETURNING id::text`,
    [staffId],
  );
  tenantId = tenant.rows[0]!.id;
});

afterAll(async () => {
  await client?.end();
  await prisma?.$disconnect();
  await db?.drop();
});

const event = (overrides: Partial<AuditEventInput> = {}): AuditEventInput => ({
  actor: { type: "system" },
  tenantId: null,
  action: "test.event",
  requestId: null,
  ...overrides,
});

interface StoredRow extends AuditRow {
  readonly details: JsonObject;
  readonly prev_hash: string | null;
  readonly hash: string;
  readonly whole_ms: boolean;
}

/** Every row in chain order, read straight from the database. */
async function chain(): Promise<StoredRow[]> {
  const { rows } = await client.query<StoredRow>(
    `SELECT id::text, platform_user_id::text, tenant_id::text, action, details, request_id,
            created_at, prev_hash, hash,
            created_at = date_trunc('milliseconds', created_at) AS whole_ms
     FROM platform_audit_event ORDER BY created_at, id`,
  );
  return rows;
}

/** Checks every link and every hash, and that the times strictly increase. */
function expectValidChain(rows: StoredRow[]): void {
  rows.forEach((row, index) => {
    const previous = index === 0 ? undefined : rows[index - 1];
    expect(row.prev_hash, `row ${index} links to the row before it`).toBe(previous?.hash ?? null);
    expect(row.hash, `row ${index} hash recomputes`).toBe(computeAuditHash(row.prev_hash, row));
    expect(row.whole_ms, `row ${index} time has no microseconds`).toBe(true);
    if (previous) expect(row.created_at.getTime()).toBeGreaterThan(previous.created_at.getTime());
  });
}

async function lastRow(): Promise<StoredRow> {
  return (await chain()).at(-1)!;
}

// The tests run in order and share one growing chain.
describe("the chain", () => {
  it("starts with no previous hash, then links each row to the one before", async () => {
    const first = await writer.appendAlone(event({ requestId: "req-1" }));
    const second = await writer.appendAlone(event({ requestId: "req-2", tenantId }));
    expect(first.prev_hash).toBeNull();
    expect(second.prev_hash).toBe(first.hash);

    const rows = await chain();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ ...second, tenant_id: tenantId, request_id: "req-2" });
    expectValidChain(rows);
  });

  it("verifies after rows with nested details are read back from Postgres", async () => {
    const nested: AuditDetails[] = [
      { step: "create_database", jobId: "job-1" },
      {
        zebra: 1,
        before: { price: "2.500000", limits: { users: null, esims: 10 }, tags: ["b", "a"] },
        after: { tags: [], limits: { esims: 20, users: undefined }, price: "3" },
      },
      {
        list: [{ z: [{ y: 1, x: [2, { b: true, a: false }] }], a: -0 }, [[]], {}],
        numbers: [1e21, 0.1, 5e-324, Number.MAX_VALUE, Number.MIN_SAFE_INTEGER],
      },
      { at: new Date("2026-12-28T10:00:00.123Z"), size: 9007199254740993n },
      { "10": "ten", "9": "nine", É: 'é😀\n"\\', "": "empty name", $type: "Json" },
      { deep: [{ apiKey: "made-up-1", more: { password: "made-up-2", ok: 1 } }] },
    ];
    for (const details of nested) {
      await writer.appendAlone(event({ details: details as AuditEventInput["details"] }));
    }
    const rows = await chain();
    expect(rows).toHaveLength(2 + nested.length);
    expectValidChain(rows);

    expect(rows[2]!.details).toEqual({
      actor: "system",
      jobId: "job-1",
      step: "create_database",
    });
    expect(rows.at(-1)!.details).toEqual({
      actor: "system",
      deep: [{ apiKey: "[redacted]", more: { password: "[redacted]", ok: 1 } }],
    });
    expect(JSON.stringify(rows)).not.toContain("made-up");
  });

  it("stays unbroken when 50 events are written at the same time", async () => {
    const before = await chain();
    const secondClient = new PrismaService(db.url);
    try {
      const writers = [writer, new AuditWriter(secondClient)];
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          writers[i % 2]!.appendAlone(event({ requestId: `par-${i}` })),
        ),
      );
    } finally {
      await secondClient.$disconnect();
    }
    const rows = await chain();
    expect(rows).toHaveLength(before.length + 50);
    expect(new Set(rows.slice(before.length).map((row) => row.request_id)).size).toBe(50);
    expectValidChain(rows);
  });

  it("stays unbroken when a transaction that started earlier writes later", async () => {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT count(*)::int FROM platform_audit_event`;
      await writer.appendAlone(event({ requestId: "started-later" }));
      await writer.append(tx, event({ requestId: "started-earlier" }));
    });
    const rows = await chain();
    expect(rows.slice(-2).map((row) => row.request_id)).toEqual([
      "started-later",
      "started-earlier",
    ]);
    expectValidChain(rows);
  });

  it("stays in order when the clock goes back", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2020-01-01T00:00:00Z"));
    try {
      await writer.appendAlone(event({ requestId: "clock-back" }));
    } finally {
      now.mockRestore();
    }
    const rows = await chain();
    expect(rows.at(-1)!.request_id).toBe("clock-back");
    expectValidChain(rows);
  });
});

describe("the caller's transaction", () => {
  const rename = (name: string, fail: boolean) =>
    prisma.$transaction(async (tx) => {
      await tx.tenant.update({ where: { id: tenantId }, data: { name } });
      await writer.append(tx, event({ tenantId, details: { after: { name } } }));
      if (fail) throw new Error("the change failed");
    });
  const tenantName = async () =>
    (await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } })).name;

  it("saves the change and its row together", async () => {
    await rename("Renamed", false);
    expect(await tenantName()).toBe("Renamed");
    expect((await lastRow()).details).toEqual({ actor: "system", after: { name: "Renamed" } });
  });

  it("saves neither when it is rolled back, and the chain goes on", async () => {
    const before = await chain();
    await expect(rename("Never", true)).rejects.toThrow("the change failed");
    expect(await tenantName()).toBe("Renamed");
    expect(await chain()).toEqual(before);

    await writer.appendAlone(event());
    expectValidChain(await chain());
  });

  it("does not save the change when the row is refused", async () => {
    const before = await chain();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.tenant.update({ where: { id: tenantId }, data: { name: "Never" } });
        await writer.append(tx, event({ details: { amount: NaN } }));
      }),
    ).rejects.toThrow("Audit details.amount");
    expect(await tenantName()).toBe("Renamed");
    expect(await chain()).toEqual(before);
  });

  it("is required: the plain client is refused", async () => {
    const before = await chain();
    await expect(writer.append(prisma, event())).rejects.toThrow("inside a transaction");
    expect(await chain()).toEqual(before);
  });

  it.each(["RepeatableRead", "Serializable"] as const)("is refused at %s", async (level) => {
    const before = await chain();
    await expect(
      prisma.$transaction((tx) => writer.append(tx, event()), { isolationLevel: level }),
    ).rejects.toThrow("Read Committed");
    expect(await chain()).toEqual(before);
  });
});

describe("the actor", () => {
  it("staff: stores the user id and the type", async () => {
    await writer.appendAlone(event({ actor: { type: "staff", userId: staffId } }));
    const row = await lastRow();
    expect(row.platform_user_id).toBe(staffId);
    expect(row.details).toEqual({ actor: "staff" });
  });

  it.each(["system", "unknown"] as const)("%s: stores no user id, and the type", async (type) => {
    await writer.appendAlone(event({ actor: { type } }));
    const row = await lastRow();
    expect(row.platform_user_id).toBeNull();
    expect(row.details).toEqual({ actor: type });
  });

  it("stores ids in lowercase, so the hash still matches", async () => {
    await writer.appendAlone(
      event({
        actor: { type: "staff", userId: staffId.toUpperCase() },
        tenantId: tenantId.toUpperCase(),
      }),
    );
    expect(await lastRow()).toMatchObject({ platform_user_id: staffId, tenant_id: tenantId });
    expectValidChain(await chain());
  });

  // Each @ts-expect-error fails the typecheck if the mistake below it becomes allowed.
  it("cannot be left out or incomplete: a type error, and refused at run time", async () => {
    const before = await chain();
    const rest = { tenantId: null, action: "test.event", requestId: null };
    // @ts-expect-error the actor is missing
    await expect(writer.appendAlone(rest)).rejects.toThrow("actor must be");
    // @ts-expect-error the staff user id is missing
    await expect(writer.appendAlone({ ...rest, actor: { type: "staff" } })).rejects.toThrow(
      "actor.userId must be a UUID",
    );
    await expect(
      // @ts-expect-error there is no such type
      writer.appendAlone({ ...rest, actor: { type: "robot" } }),
    ).rejects.toThrow("actor must be");
    for (const userId of ["", "owner"]) {
      await expect(writer.appendAlone(event({ actor: { type: "staff", userId } }))).rejects.toThrow(
        "actor.userId must be a UUID",
      );
    }
    expect(await chain()).toEqual(before);
  });

  it("cannot be set in details: a type error, and refused at run time", async () => {
    const before = await chain();
    await expect(
      // @ts-expect-error actor is reserved
      writer.appendAlone(event({ details: { actor: "staff" } })),
    ).rejects.toThrow("details.actor is set by the writer");
    expect(await chain()).toEqual(before);
  });
});

describe("other values", () => {
  it.each([
    ["an action without a dot", { action: "event" }],
    ["an action with capitals", { action: "Test.Event" }],
    ["a tenant id that is not a UUID", { tenantId: "enigma" }],
    ["an empty request id", { requestId: "" }],
    ["a request id with a space", { requestId: "req 1" }],
    ["a request id that is too long", { requestId: "x".repeat(201) }],
  ])("refuses %s", async (_case, overrides) => {
    await expect(writer.appendAlone(event(overrides))).rejects.toThrow(/^audit: /);
  });
});

describe("the table", () => {
  it.each([
    ["UPDATE", "UPDATE platform_audit_event SET action = 'test.changed'"],
    ["DELETE", "DELETE FROM platform_audit_event"],
    ["TRUNCATE", "TRUNCATE platform_audit_event"],
  ])("refuses %s", async (operation, sql) => {
    const before = await chain();
    await expect(client.query(sql)).rejects.toThrow(`${operation} is not allowed`);
    expect(await chain()).toEqual(before);
  });
});

describe("AuditModule", () => {
  it("gives the writer to the app", async () => {
    const folder = new TempSecretFolder();
    try {
      const env = folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url });
      const module = await Test.createTestingModule({
        imports: [WorkerModule.forRoot(loadSettings({ ...TEST_VALUES, ...env }))],
      }).compile();
      try {
        await module.get(AuditWriter, { strict: false }).appendAlone(event());
      } finally {
        await module.close();
      }
    } finally {
      folder.remove();
    }
    expectValidChain(await chain());
  });
});
