import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployConfig } from "../../src/core/config/deploy-config.js";
import { scramVerifier } from "../../src/modules/deploy/database/scram.js";
import {
  connectAsAdmin,
  databaseName,
  TenantDatabase,
  TenantDatabaseOwnerError,
} from "../../src/modules/deploy/database/tenant-database.js";
import {
  FakeTenantSecrets,
  InMemorySecretBackend,
} from "../../src/modules/secrets/fake-secret-store.js";
import { secretName } from "../../src/modules/secrets/secret-names.js";
import { TenantRef } from "../../src/modules/secrets/tenant-ref.js";
import { testTenant } from "../tenant-secrets-suite.js";
import { podmanSocket } from "./podman-test.js";
import { startTenantPostgres, type TenantPostgres } from "./tenant-postgres.js";

const ALLOW = { check: async () => undefined };
/** Postgres: "permission denied". */
const DENIED = { code: "42501" };

/** Runs one query on its own connection. */
async function query(url: string, sql: string, values?: unknown[]) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}

describe.skipIf(!podmanSocket)("tenant databases on a real Postgres", () => {
  let server: TenantPostgres;
  let config: DeployConfig;
  let secrets: FakeTenantSecrets;
  let databases: TenantDatabase;

  beforeAll(async () => {
    server = await startTenantPostgres();
    config = {
      podmanSocket: "/none",
      tenantApiImage: "localhost/none",
      tenantNetwork: "none",
      tenantDbHost: server.host,
      tenantDbPort: server.port,
      tenantDbAdminUrl: () => server.adminUrl,
    };
    secrets = new FakeTenantSecrets();
    databases = new TenantDatabase(config, secrets, ALLOW);
  });
  afterAll(async () => server?.remove());

  const urlOf = (tenant: TenantRef, from = secrets) =>
    from.forTenant(tenant).get(secretName(tenant, "db-url"));
  const withDatabase = (url: string, database: string) => {
    const other = new URL(url);
    other.pathname = `/${database}`;
    return other.toString();
  };
  const asSuperuser = (sql: string, values?: unknown[]) => query(server.superuserUrl, sql, values);
  const exists = async (tenant: TenantRef) => {
    const name = databaseName(tenant);
    const [row] = await asSuperuser(
      `SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1) AS database,
              EXISTS (SELECT FROM pg_roles WHERE rolname = $1) AS "user"`,
      [name],
    );
    return row;
  };

  it("has a provisioner that can connect to postgres and is not a superuser", async () => {
    expect(
      await query(
        server.adminUrl,
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls,
                current_setting('createrole_self_grant') AS self_grant,
                current_setting('log_min_error_statement') AS log_statements
         FROM pg_roles WHERE rolname = current_user`,
      ),
    ).toEqual([
      {
        rolsuper: false,
        rolcreatedb: true,
        rolcreaterole: true,
        rolreplication: false,
        rolbypassrls: false,
        self_grant: "set, inherit",
        log_statements: "panic",
      },
    ]);
    await expect(
      query(withDatabase(server.adminUrl, "template1"), "SELECT 1"),
    ).rejects.toMatchObject(DENIED);
  });

  it("creates a database that the tenant owns and can migrate, and repeats without a change", async () => {
    const tenant = testTenant();
    const name = databaseName(tenant);
    expect(await databases.create(tenant)).toEqual({
      host: server.host,
      port: server.port,
      database: name,
      secretName: secretName(tenant, "db-url"),
      secret: "created",
      user: "created",
      databaseResult: "created",
    });
    const url = await urlOf(tenant);
    // What the tenant's first migration needs: an extension, tables and temporary tables.
    await query(url, "CREATE EXTENSION citext; CREATE TABLE kept (id int); CREATE TEMP TABLE t ()");
    expect(
      await query(
        url,
        `SELECT current_user AS "user", current_database() AS database, rolsuper, rolcreatedb,
                rolcreaterole FROM pg_roles WHERE rolname = current_user`,
      ),
    ).toEqual([
      { user: name, database: name, rolsuper: false, rolcreatedb: false, rolcreaterole: false },
    ]);

    expect(await databases.create(tenant)).toMatchObject({
      secret: "kept",
      user: "kept",
      databaseResult: "kept",
    });
    expect(await urlOf(tenant)).toBe(url);
    expect(await query(url, "SELECT * FROM kept")).toEqual([]);
  });

  it("lets a tenant connect to its own database only", async () => {
    const [a, b] = [testTenant(), testTenant()];
    await databases.create(a);
    await databases.create(b);
    const url = await urlOf(a);
    for (const other of [databaseName(b), "postgres", "template1"]) {
      await expect(query(withDatabase(url, other), "SELECT 1")).rejects.toMatchObject(DENIED);
    }
    await expect(query(url, `SET ROLE ${databaseName(b)}`)).rejects.toMatchObject(DENIED);
    await expect(query(url, "SET ROLE strata_provisioner")).rejects.toMatchObject(DENIED);
  });

  it("uses the address from the settings when it changes, with the same password", async () => {
    const tenant = testTenant();
    await databases.create(tenant);
    const before = new URL(await urlOf(tenant));
    const moved = new TenantDatabase({ ...config, tenantDbHost: "localhost" }, secrets, ALLOW);
    expect(await moved.create(tenant)).toMatchObject({ secret: "updated", host: "localhost" });
    const after = new URL(await urlOf(tenant));
    expect(after.hostname).toBe("localhost");
    expect(after.password).toBe(before.password);
  });

  it("drops a database in use and its user, can be repeated, and leaves other tenants", async () => {
    const [gone, stays] = [testTenant(), testTenant()];
    await databases.create(gone);
    await databases.create(stays);
    const open = new pg.Client({ connectionString: await urlOf(gone) });
    open.on("error", () => undefined); // the server closes it
    await open.connect();

    const name = databaseName(gone);
    expect(await databases.drop(gone)).toEqual({
      database: name,
      databaseRemoved: true,
      userRemoved: true,
    });
    expect(await databases.drop(gone)).toEqual({
      database: name,
      databaseRemoved: false,
      userRemoved: false,
    });
    expect(await exists(gone)).toEqual({ database: false, user: false });
    expect(await exists(stays)).toEqual({ database: true, user: true });
    await query(await urlOf(stays), "SELECT 1");

    // The secret is left to the clean-up. Creating again works with it.
    expect(await databases.create(gone)).toMatchObject({ secret: "kept", user: "created" });
    await query(await urlOf(gone), "SELECT 1");
  });

  it("handles the same tenant twice at once", async () => {
    const tenant = testTenant();
    const results = await Promise.all([databases.create(tenant), databases.create(tenant)]);
    expect(results.map((r) => r.user).sort()).toEqual(["created", "kept"]);
    await query(await urlOf(tenant), "SELECT 1");
  });

  describe("never changes what is not the tenant's", () => {
    it.each([
      ["no comment", null],
      ["another tenant's id", `strata.tenant-id=${randomUUID()}`],
    ])("a user with %s", async (_what, comment) => {
      const tenant = testTenant();
      const name = databaseName(tenant);
      await asSuperuser(`CREATE ROLE ${name} LOGIN PASSWORD 'other'`);
      if (comment) await asSuperuser(`COMMENT ON ROLE ${name} IS '${comment}'`);
      const password = () =>
        asSuperuser("SELECT rolpassword FROM pg_authid WHERE rolname=$1", [name]);
      const before = await password();
      await expect(databases.create(tenant)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      await expect(databases.drop(tenant)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      expect(await password()).toEqual(before);
      expect(secrets.memory.names()).not.toContain(secretName(tenant, "db-url"));
    });

    it("a database of another user", async () => {
      const tenant = testTenant();
      await asSuperuser(`CREATE DATABASE ${databaseName(tenant)}`);
      await expect(databases.create(tenant)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      await expect(databases.drop(tenant)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      expect(await exists(tenant)).toEqual({ database: true, user: false });
    });

    it("the same slug under a new tenant id", async () => {
      const tenant = testTenant();
      await databases.create(tenant);
      const other = TenantRef.of(randomUUID(), tenant.slug);
      const fresh = new TenantDatabase(config, new FakeTenantSecrets(), ALLOW);
      await expect(fresh.create(other)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      await expect(fresh.drop(other)).rejects.toBeInstanceOf(TenantDatabaseOwnerError);
      await query(await urlOf(tenant), "SELECT 1");
    });
  });

  /**
   * Stops an action at its nth step, before or after the step is done, by breaking the
   * connection. The steps are every query and every write of a secret.
   */
  function crashingAt(n: number, when: "before" | "after", memory: InMemorySecretBackend) {
    let steps = 0;
    const step = async <T>(work: () => Promise<T>): Promise<T> => {
      const crash = ++steps === n;
      if (crash && when === "before") throw new Error("crash");
      const result = await work();
      if (crash) throw new Error("crash");
      return result;
    };
    const backend = new InMemorySecretBackend();
    backend.inspectSecret = (name) => memory.inspectSecret(name);
    backend.readSecretValue = (name) => memory.readSecretValue(name);
    backend.createSecret = (...args) => step(() => memory.createSecret(...args));
    return new TenantDatabase(config, new FakeTenantSecrets(backend), ALLOW, async (url) => {
      const db = await connectAsAdmin(url);
      return { query: (sql, values) => step(() => db.query(sql, values)), end: () => db.end() };
    });
  }

  it.each(["before", "after"] as const)(
    "create and drop can be repeated after a crash %s any step",
    async (when) => {
      let createSteps = 0;
      for (let n = 1; ; n++) {
        const tenant = testTenant();
        const own = new FakeTenantSecrets();
        const crashed = await crashingAt(n, when, own.memory)
          .create(tenant)
          .then(
            () => false,
            (error: Error) => error.message === "crash" || Promise.reject(error),
          );
        const saved = own.memory.names().length ? await urlOf(tenant, own) : null;
        await new TenantDatabase(config, own, ALLOW).create(tenant);
        const url = await urlOf(tenant, own);
        if (saved) expect(url).toBe(saved); // the same password
        await query(url, "SELECT 1");
        const [acl] = await asSuperuser(
          "SELECT has_database_privilege('public', $1, 'CONNECT') OR has_database_privilege('public', $1, 'TEMP') AS open",
          [databaseName(tenant)],
        );
        expect(acl).toEqual({ open: false });
        if (!crashed) break;
        createSteps = n;
      }
      expect(createSteps).toBeGreaterThanOrEqual(11);

      let dropSteps = 0;
      for (let n = 1; ; n++) {
        const tenant = testTenant();
        await databases.create(tenant);
        const crashed = await crashingAt(n, when, secrets.memory)
          .drop(tenant)
          .then(
            () => false,
            (error: Error) => error.message === "crash" || Promise.reject(error),
          );
        await databases.drop(tenant);
        expect(await exists(tenant)).toEqual({ database: false, user: false });
        if (!crashed) break;
        dropSteps = n;
      }
      expect(dropSteps).toBeGreaterThanOrEqual(5);
    },
    60_000,
  );

  it("writes no password or verifier to the server log, even when a statement fails", async () => {
    const tenant = testTenant();
    await databases.create(tenant);
    const { password } = new URL(await urlOf(tenant));
    const verifier = scramVerifier(password);
    // Fails, because the user exists.
    await expect(
      query(server.adminUrl, `CREATE ROLE ${databaseName(tenant)} LOGIN PASSWORD '${verifier}'`),
    ).rejects.toMatchObject({ code: "42710" });

    const logs = await server.logs();
    expect(logs).toContain(`role "${databaseName(tenant)}" already exists`); // it was logged
    expect(logs).not.toContain("SCRAM-SHA-256$");
    for (const secret of [...server.passwords, password]) expect(logs).not.toContain(secret);
  });
});
