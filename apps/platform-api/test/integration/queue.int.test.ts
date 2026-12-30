import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueSender } from "../../src/core/queue/queue-sender.js";
import { PROVISIONING_QUEUE, TENANT_LIMITS_QUEUE } from "../../src/core/queue/queues.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let client: pg.Client;
let prisma: PrismaService;
let worker: QueueConnection;
let api: QueueConnection;
let sender: QueueSender;

beforeAll(async () => {
  db = await createTestDatabase();
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
  prisma = new PrismaService(db.url);
  worker = new QueueConnection(db.url, "worker");
  api = new QueueConnection(db.url, "sender");
  sender = new QueueSender(api);
});

afterAll(async () => {
  await api?.onModuleDestroy();
  await worker?.onModuleDestroy();
  await prisma?.$disconnect();
  await client?.end();
  await db?.drop();
});

async function messages() {
  const { rows } = await client.query<{ data: unknown; wait: number }>(
    `SELECT data, round(extract(epoch FROM start_after - created_on))::int AS wait
     FROM pgboss.job WHERE name = $1 ORDER BY created_on`,
    [PROVISIONING_QUEUE.name],
  );
  return rows;
}

// In order: the first test needs a database the worker has never used.
describe("job queue", () => {
  it("tells the API to start the worker first, and creates nothing itself", async () => {
    await expect(sender.ready()).rejects.toThrow(/Start the worker first/);
    const { rows } = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss'");
    expect(rows).toEqual([]);
  });

  it("is created by the worker, and then the same API can connect", async () => {
    await worker.onApplicationBootstrap();
    await sender.ready();
    const { rows } = await client.query(
      `SELECT heartbeat_seconds, expire_seconds, retry_limit, retry_delay FROM pgboss.queue WHERE name = $1`,
      [PROVISIONING_QUEUE.name],
    );
    expect(rows).toEqual([
      { heartbeat_seconds: 30, expire_seconds: 21_600, retry_limit: 10, retry_delay: 30 },
    ]);
  });

  it("can be started again on a database that has it", async () => {
    const second = new QueueConnection(db.url, "worker");
    await second.onApplicationBootstrap();
    await second.onModuleDestroy();
  });

  it("sends nothing when the transaction is rolled back", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await sender.send(tx, PROVISIONING_QUEUE, { jobId: "undone" });
        throw new Error("undo");
      }),
    ).rejects.toThrow("undo");
    expect(await messages()).toEqual([]);
  });

  it("sends on commit, now or after a delay", async () => {
    await prisma.$transaction(async (tx) => {
      await sender.send(tx, PROVISIONING_QUEUE, { jobId: "now" });
    });
    await prisma.$transaction(async (tx) => {
      await sender.send(tx, PROVISIONING_QUEUE, { jobId: "later" }, { delaySeconds: 30 });
    });
    expect(await messages()).toEqual([
      { data: { jobId: "now" }, wait: 0 },
      { data: { jobId: "later" }, wait: 30 },
    ]);
  });

  it("runs one message per key at a time, and never refuses or drops another", async () => {
    const send = (tenantId: string) =>
      prisma.$transaction((tx) =>
        sender.send(tx, TENANT_LIMITS_QUEUE, { tenantId }, { key: tenantId }),
      );
    const boss = await worker.ready();
    const fetch = async () =>
      (await boss.fetch<{ tenantId: string }>(TENANT_LIMITS_QUEUE.name, { batchSize: 10 })).map(
        ({ id, data }) => ({ id, tenantId: data.tenantId }),
      );

    const first = await send("a");
    expect(await fetch()).toEqual([{ id: first, tenantId: "a" }]);
    // While the first runs: two more for the same tenant, and one for another.
    const second = await send("a");
    const third = await send("a");
    const other = await send("b");
    expect(await fetch()).toEqual([{ id: other, tenantId: "b" }]);

    // The first fails and waits to retry; that does not hold the next one back.
    await boss.fail(TENANT_LIMITS_QUEUE.name, first);
    expect(await fetch()).toEqual([{ id: second, tenantId: "a" }]);
    expect(await send("a")).toEqual(expect.any(String));
    await boss.complete(TENANT_LIMITS_QUEUE.name, second);
    expect(await fetch()).toEqual([{ id: third, tenantId: "a" }]);
  });

  it("says so when this version's queue was not created yet", async () => {
    const missing = { ...TENANT_LIMITS_QUEUE, name: "not-created" };
    await expect(
      prisma.$transaction((tx) => sender.send(tx, missing, { tenantId: "a" }, { key: "a" })),
    ).rejects.toThrow("Queue not-created is missing. Start the worker first");
  });
});
