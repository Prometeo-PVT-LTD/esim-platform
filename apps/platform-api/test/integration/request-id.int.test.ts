import { Controller, type INestApplication, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiModule } from "../../src/api.module.js";
import { RequestId, setupRequestId } from "../../src/core/request-id.js";
import { loadSettings } from "../../src/core/startup.js";
import { AuditModule } from "../../src/modules/audit/audit.module.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { Public } from "../../src/modules/permissions/access.decorators.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

/** Exists only in this test: no real route writes audit events yet. */
@Controller("test-only")
class TestOnlyController {
  constructor(private readonly audit: AuditWriter) {}

  @Post("event")
  @Public()
  async write(@RequestId() requestId: string) {
    const { id } = await this.audit.appendAlone({
      actor: { type: "system" },
      tenantId: null,
      action: "test.event",
      requestId,
    });
    return { id };
  }
}

let db: TestDatabase;
let folder: TempSecretFolder;
let app: INestApplication;
let client: pg.Client;
let url: string;

beforeAll(async () => {
  db = await createTestDatabase();
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
  folder = new TempSecretFolder();
  const env = folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url });
  const module = await Test.createTestingModule({
    imports: [ApiModule.forRoot(loadSettings({ ...TEST_VALUES, ...env })), AuditModule],
    controllers: [TestOnlyController],
  }).compile();
  app = module.createNestApplication({ logger: false });
  setupRequestId(app);
  await app.listen(0, "127.0.0.1");
  url = await app.getUrl();
});

afterAll(async () => {
  await app?.close();
  await client?.end();
  folder?.remove();
  await db?.drop();
});

describe("the audit row of a request", () => {
  it.each([
    ["a valid id", { "X-Request-Id": "req-42" }, /^req-42$/],
    ["an invalid id", { "X-Request-Id": "req 42" }, /^[0-9a-f-]{36}$/],
    ["no id", {}, /^[0-9a-f-]{36}$/],
  ])("with %s stores the id returned in the response", async (_case, headers, expected) => {
    const response = await fetch(`${url}/test-only/event`, {
      method: "POST",
      headers: { ...(headers as Record<string, string>), Origin: "http://localhost:3100" },
    });
    expect(response.status).toBe(201);
    const returned = response.headers.get("x-request-id");
    expect(returned).toMatch(expected);

    const { id } = (await response.json()) as { id: string };
    const { rows } = await client.query<{ request_id: string }>(
      "SELECT request_id FROM platform_audit_event WHERE id = $1",
      [id],
    );
    expect(rows).toEqual([{ request_id: returned }]);
  });
});
