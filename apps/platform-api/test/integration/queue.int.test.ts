import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueSender } from "../../src/core/queue/queue-sender.js";
import { PROVISIONING_QUEUE } from "../../src/core/queue/queues.js";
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
});
