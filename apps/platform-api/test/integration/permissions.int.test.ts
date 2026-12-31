import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSIONS } from "../../src/modules/permissions/permission-codes.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let client: pg.Client;

beforeAll(async () => {
  db = await createTestDatabase();
  client = new pg.Client({ connectionString: db.url });
  await client.connect();
});

afterAll(async () => {
  await client?.end();
  await db?.drop();
});

// Sorting happens here, not in SQL, so both sides use the same order.
const byCode = (a: { code: string }, b: { code: string }) => (a.code < b.code ? -1 : 1);

/** Every "role:code" pair stored in the database, sorted. */
async function storedRoleLinks(): Promise<string[]> {
  const { rows } = await client.query<{ link: string }>(
    `SELECT r.code || ':' || p.code AS link
     FROM platform_role_permission rp
     JOIN platform_role r ON r.id = rp.role_id
     JOIN platform_permission p ON p.id = rp.permission_id`,
  );
  return rows.map((row) => row.link).sort();
}

async function rolesWith(code: string): Promise<string[]> {
  const { rows } = await client.query<{ role: string }>(
    `SELECT r.code AS role
     FROM platform_role_permission rp
     JOIN platform_role r ON r.id = rp.role_id
     JOIN platform_permission p ON p.id = rp.permission_id
     WHERE p.code = $1`,
    [code],
  );
  return rows.map((row) => row.role).sort();
}

describe("platform permissions in the database", () => {
  it("has the same codes, descriptions and MFA flags as permission-codes.ts", async () => {
    const { rows } = await client.query<{
      code: string;
      description: string;
      requires_mfa: boolean;
    }>("SELECT code, description, requires_mfa FROM platform_permission");

    const expected = PERMISSIONS.map((p) => ({
      code: p.code,
      description: p.description,
      requires_mfa: p.requiresMfa,
    })).sort(byCode);

    expect([...rows].sort(byCode)).toEqual(expected);
  });

  it("has the same role links as permission-codes.ts, nothing missing or extra", async () => {
    const expected = PERMISSIONS.flatMap((p) => p.roles.map((role) => `${role}:${p.code}`)).sort();
    expect(await storedRoleLinks()).toEqual(expected);
  });

  it("does not give support tenant.create", async () => {
    expect(await rolesWith("tenant.create")).not.toContain("support");
  });

  it("gives billing invoice.void", async () => {
    expect(await rolesWith("invoice.void")).toContain("billing");
  });

  it("gives tenant.delete to owner only", async () => {
    expect(await rolesWith("tenant.delete")).toEqual(["owner"]);
  });

  it("gives plan.internal.assign to owner only", async () => {
    expect(await rolesWith("plan.internal.assign")).toEqual(["owner"]);
  });

  it("gives every role platform_account.password.change", async () => {
    expect(await rolesWith("platform_account.password.change")).toEqual([
      "billing",
      "operator",
      "owner",
      "support",
    ]);
  });
});
