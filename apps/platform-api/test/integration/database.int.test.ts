import type { INestApplicationContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { loadSettings } from "../../src/core/startup.js";
import { WorkerModule } from "../../src/worker.module.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let folder: TempSecretFolder;
let app: INestApplicationContext;

beforeAll(async () => {
  db = await createTestDatabase();
  folder = new TempSecretFolder();
  // The real startup path: the URL is written to a secret file and read by FileSecretStore.
  const env = folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url });
  const settings = loadSettings({ ...TEST_VALUES, ...env });
  const module = await Test.createTestingModule({
    imports: [WorkerModule.forRoot(settings)],
  }).compile();
  app = await module.init();
});

afterAll(async () => {
  await app?.close();
  folder?.remove();
  await db?.drop();
});

describe("database connection", () => {
  it("connects with the URL from the DATABASE_URL_FILE secret", async () => {
    const prisma = app.get(PrismaService);
    const [row] = await prisma.$queryRaw<
      { database: string }[]
    >`SELECT current_database() AS database`;
    expect(db.url.endsWith(`/${row?.database}`)).toBe(true);
  });

  it("reads the migrated platform tables", async () => {
    const prisma = app.get(PrismaService);
    const [row] = await prisma.$queryRaw<{ tables: number }[]>`
      SELECT count(*)::int AS tables FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'`;
    expect(row?.tables).toBe(20);
  });
});
