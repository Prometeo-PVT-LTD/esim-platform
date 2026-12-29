import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../../src/generated/prisma/client.js";
import { DeploymentRepository } from "../../src/modules/deploy/deployment.repository.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let client: pg.Client;
let prisma: PrismaClient;

beforeAll(async () => {
  db = await createTestDatabase();
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await client?.end();
  await db?.drop();
});

it("reads a tenant's deployment status, or null without a row", async () => {
  const { rows } = await client.query(
    `WITH staff AS (
       INSERT INTO platform_user (username, email, name, role_id)
       SELECT 'test', 'test@example.com', 'Test', id FROM platform_role LIMIT 1 RETURNING id)
     INSERT INTO tenant (name, slug, owner_name, owner_email, created_by)
     SELECT 'Test', 'testdeploy', 'Test', 'test@example.com', id FROM staff RETURNING id`,
  );
  const { id } = rows[0];
  const repository = new DeploymentRepository(prisma);
  expect(await repository.findState(id)).toBeNull();

  await client.query("INSERT INTO tenant_deployment (tenant_id) VALUES ($1)", [id]);
  expect(await repository.findState(id)).toEqual({ status: "provisioning", provisionedAt: null });

  await client.query(
    "UPDATE tenant_deployment SET status = 'failed', provisioned_at = '2026-12-01T00:00:00Z' WHERE tenant_id = $1",
    [id],
  );
  expect(await repository.findState(id)).toEqual({
    status: "failed",
    provisionedAt: new Date("2026-12-01T00:00:00Z"),
  });
});
