import { Test } from "@nestjs/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiModule } from "../../src/api.module.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { loadSettings } from "../../src/core/startup.js";
import {
  type AppendedAuditRow,
  type AuditEventInput,
  AuditWriter,
} from "../../src/modules/audit/audit-writer.js";
import {
  type AuditListQuery,
  AuditService,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
} from "../../src/modules/audit/audit.service.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let prisma: PrismaService;
let writer: AuditWriter;
let service: AuditService;
let staffId: string;
let otherStaffId: string;
let tenantId: string;
/** The 6 events every test reads, oldest first. */
const rows: AppendedAuditRow[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  prisma = new PrismaService(db.url);
  writer = new AuditWriter(prisma);
  service = new AuditService(prisma);

  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  const newId = async (sql: string, values: unknown[]) =>
    (await client.query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0]!.id;
  const newStaff = (name: string) =>
    newId(
      `INSERT INTO platform_user (username, email, name, role_id)
       SELECT $1::text, $1::text || '@example.com', $1::text, id
       FROM platform_role WHERE code = 'owner'`,
      [name],
    );
  staffId = await newStaff("first");
  otherStaffId = await newStaff("second");
  tenantId = await newId(
    `INSERT INTO tenant (name, slug, owner_name, owner_email, created_by)
     VALUES ('Test', 'enigma', 'Owner', 'owner@example.com', $1)`,
    [staffId],
  );
  await client.end();

  const events: AuditEventInput[] = [
    {
      actor: { type: "staff", userId: staffId },
      tenantId,
      action: "test.create",
      requestId: "req-1",
      details: { after: { name: "Enigma", token: "made-up" } },
    },
    { actor: { type: "system" }, tenantId, action: "test.step", requestId: null },
    { actor: { type: "system" }, tenantId: null, action: "test.job", requestId: null },
    { actor: { type: "unknown" }, tenantId: null, action: "test.sign_in", requestId: "req-2" },
    {
      actor: { type: "staff", userId: otherStaffId },
      tenantId,
      action: "test.update",
      requestId: "req-3",
    },
    {
      actor: { type: "staff", userId: staffId },
      tenantId: null,
      action: "test.update",
      requestId: "req-3",
    },
  ];
  for (const event of events) rows.push(await writer.appendAlone(event));
});

afterAll(async () => {
  await prisma?.$disconnect();
  await db?.drop();
});

/** The events found, as their numbers in rows (1 is the oldest). */
async function numbers(query: AuditListQuery): Promise<number[]> {
  const { events } = await service.list(query);
  return events.map((event) => rows.findIndex((row) => row.id === event.id) + 1);
}

describe("AuditService.list", () => {
  it("lists every event, newest first", async () => {
    expect(await numbers({})).toEqual([6, 5, 4, 3, 2, 1]);
    expect((await service.list()).nextCursor).toBeNull();
  });

  it("gives the event as stored, with secrets redacted and without the hashes", async () => {
    const { events } = await service.list({ action: "test.create" });
    expect(events).toEqual([
      {
        id: rows[0]!.id,
        platformUserId: staffId,
        tenantId,
        action: "test.create",
        details: { actor: "staff", after: { name: "Enigma", token: "[redacted]" } },
        requestId: "req-1",
        createdAt: rows[0]!.created_at,
      },
    ]);
  });

  it.each<[string, () => AuditListQuery, number[]]>([
    ["a staff member", () => ({ platformUserId: staffId }), [6, 1]],
    ["staff", () => ({ actorType: "staff" }), [6, 5, 1]],
    ["system", () => ({ actorType: "system" }), [3, 2]],
    ["unknown", () => ({ actorType: "unknown" }), [4]],
    ["a tenant", () => ({ tenantId }), [5, 2, 1]],
    ["an action", () => ({ action: "test.update" }), [6, 5]],
    ["a request id", () => ({ requestId: "req-3" }), [6, 5]],
    ["from (included)", () => ({ from: rows[3]!.created_at }), [6, 5, 4]],
    ["to (not included)", () => ({ to: rows[3]!.created_at }), [3, 2, 1]],
    ["from and to", () => ({ from: rows[1]!.created_at, to: rows[3]!.created_at }), [3, 2]],
    ["several filters", () => ({ tenantId, actorType: "staff", action: "test.update" }), [5]],
    ["filters nothing matches", () => ({ actorType: "system", requestId: "req-1" }), []],
    ["part of an action", () => ({ action: "test" }), []],
    ["an action prefix", () => ({ actionPrefix: "test." }), [6, 5, 4, 3, 2, 1]],
    ["a longer action prefix", () => ({ actionPrefix: "test.up" }), [6, 5]],
    ["a prefix and an exact action", () => ({ actionPrefix: "test.", action: "test.job" }), [3]],
    [
      "a prefix the exact action does not have",
      () => ({ actionPrefix: "x.", action: "test.job" }),
      [],
    ],
    ["a prefix with _ taken literally", () => ({ actionPrefix: "test_" }), []],
    ["a prefix with % taken literally", () => ({ actionPrefix: "%" }), []],
    ["a prefix with a real _", () => ({ actionPrefix: "test.sign_" }), [4]],
  ])("filters by %s", async (_case, query, expected) => {
    expect(await numbers(query())).toEqual(expected);
  });

  it("gives every event once over several pages, also while events are added", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.list({ tenantId, limit: 2, cursor });
      seen.push(...page.events.map((event) => event.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      if (pages === 1) {
        await writer.appendAlone({
          actor: { type: "system" },
          tenantId,
          action: "test.added_later",
          requestId: null,
        });
      }
    } while (cursor);
    expect(pages).toBe(2);
    expect(seen).toEqual([rows[4]!.id, rows[1]!.id, rows[0]!.id]);
  });

  it("has no next page when the last page is exactly full", async () => {
    const page = await service.list({ actorType: "staff", limit: 3 });
    expect(page.events).toHaveLength(3);
    expect(page.nextCursor).toBeNull();
  });

  it.each([
    ["a limit of 0", { limit: 0 }],
    ["a limit that is too high", { limit: MAX_PAGE_SIZE + 1 }],
    ["an id that is not a UUID", { tenantId: "enigma" }],
    ["an unknown actor type", { actorType: "robot" }],
    ["an invalid date", { from: new Date("wrong") }],
    ["a misspelled filter", { tenant: "x" }],
  ])("refuses %s", async (_case, query) => {
    await expect(service.list(query as AuditListQuery)).rejects.toThrow();
  });

  it("returns a limited page when no limit is given", async () => {
    for (let n = 0; n < DEFAULT_PAGE_SIZE; n += 1) {
      await writer.appendAlone({
        actor: { type: "system" },
        tenantId: null,
        action: "test.many",
        requestId: null,
      });
    }
    const page = await service.list();
    expect(page.events).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(page.nextCursor).toBe(page.events.at(-1)!.id);
  });
});

describe("AuditModule in the API", () => {
  it("provides the service; GET /audit is behind the access guard", async () => {
    const folder = new TempSecretFolder();
    try {
      const env = folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url });
      const module = await Test.createTestingModule({
        imports: [ApiModule.forRoot(loadSettings({ ...TEST_VALUES, ...env }))],
      }).compile();
      const app = module.createNestApplication({ logger: false });
      try {
        await app.listen(0, "127.0.0.1");
        const { events } = await app.get(AuditService, { strict: false }).list({ limit: 1 });
        expect(events).toHaveLength(1);
        expect((await fetch(`${await app.getUrl()}/audit`)).status).toBe(401);
        for (const path of ["platform-audit", "audit-events"]) {
          expect((await fetch(`${await app.getUrl()}/${path}`)).status).toBe(404);
        }
      } finally {
        await app.close();
      }
    } finally {
      folder.remove();
    }
  });
});
