import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { type DeployConfig, DeployNotConfiguredError } from "../src/core/config/deploy-config.js";
import { scramVerifier } from "../src/modules/deploy/database/scram.js";
import {
  type AdminConnection,
  databaseName,
  TenantDatabase,
  TenantDatabaseError,
} from "../src/modules/deploy/database/tenant-database.js";
import type { DeploymentState } from "../src/modules/deploy/deployment.repository.js";
import { RemovalGuard, TenantNotRemovableError } from "../src/modules/deploy/removal-guard.js";
import { FakeTenantSecrets } from "../src/modules/secrets/fake-secret-store.js";
import { secretName } from "../src/modules/secrets/secret-names.js";
import { TenantRef } from "../src/modules/secrets/tenant-ref.js";
import { testTenant } from "./tenant-secrets-suite.js";

const ADMIN_PASSWORD = "made-up-admin-password";
const CONFIG: DeployConfig = {
  podmanSocket: "/none",
  tenantApiImage: "localhost/none",
  tenantNetwork: "none",
  tenantDbHost: "tenant-postgres",
  tenantDbPort: 5432,
  tenantDbAdminUrl: () => `postgresql://admin:${ADMIN_PASSWORD}@127.0.0.1:1/postgres`,
};
const ALLOW = { check: async () => undefined };

/** A connection where nothing exists yet, and which records what it is asked. */
function emptyServer(answer: (sql: string) => void = () => undefined) {
  const asked: string[] = [];
  let ended = 0;
  const connect = async (): Promise<AdminConnection> => ({
    query: async (sql) => {
      asked.push(sql);
      answer(sql);
      return { rows: [] };
    },
    end: async () => {
      ended++;
    },
  });
  return { asked, connect, ended: () => ended };
}

describe("scramVerifier", () => {
  it("matches the example in RFC 7677", () => {
    expect(scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"))).toBe(
      "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
    );
  });

  it("uses a new salt each time, and refuses text that needs preparing", () => {
    expect(scramVerifier("pencil")).not.toBe(scramVerifier("pencil"));
    for (const bad of ["", "a b", "é", "a\n"]) {
      expect(() => scramVerifier(bad)).toThrow(/plain ASCII/);
    }
  });
});

describe("RemovalGuard", () => {
  const tenant = TenantRef.of(randomUUID(), "acme");
  const check = (state: DeploymentState | null) =>
    new RemovalGuard({ findState: async () => state }).check(tenant);

  it.each(["provisioning", "failed"] as const)(
    "allows %s, if it was never live",
    async (status) => {
      await expect(check({ status, provisionedAt: null })).resolves.toBeUndefined();
    },
  );

  it.each(["provisioning", "failed"] as const)(
    "refuses %s, if it has been live",
    async (status) => {
      await expect(check({ status, provisionedAt: new Date() })).rejects.toThrow(/has been live/);
    },
  );

  it.each(["ready", "suspended", "decommissioned"] as const)("refuses %s", async (status) => {
    await expect(check({ status, provisionedAt: null })).rejects.toThrow(
      `Nothing of tenant acme was removed: its deployment is ${status}`,
    );
  });

  it("refuses a tenant without a deployment record", async () => {
    await expect(check(null)).rejects.toBeInstanceOf(TenantNotRemovableError);
  });
});

describe("TenantDatabase", () => {
  it("fails clearly when deploys are not set up", async () => {
    const database = new TenantDatabase(null, new FakeTenantSecrets(), ALLOW);
    await expect(database.create(testTenant())).rejects.toBeInstanceOf(DeployNotConfiguredError);
    await expect(database.drop(testTenant())).rejects.toBeInstanceOf(DeployNotConfiguredError);
  });

  it("connects to nothing when the guard refuses", async () => {
    const server = emptyServer();
    const guard = new RemovalGuard({ findState: async () => null });
    const database = new TenantDatabase(CONFIG, new FakeTenantSecrets(), guard, server.connect);
    await expect(database.drop(testTenant())).rejects.toBeInstanceOf(TenantNotRemovableError);
    expect(server.asked).toEqual([]);
  });

  it("sends the verifier, never the password", async () => {
    const server = emptyServer();
    const secrets = new FakeTenantSecrets();
    const tenant = testTenant();
    await new TenantDatabase(CONFIG, secrets, ALLOW, server.connect).create(tenant);
    const url = new URL(await secrets.forTenant(tenant).get(secretName(tenant, "db-url")));
    expect(url.password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(server.asked.join("\n")).toContain("SCRAM-SHA-256$4096:");
    expect(server.asked.join("\n")).not.toContain(url.password);
    expect(server.ended()).toBe(1);
  });

  it("replaces a driver error with its code, without SQL", async () => {
    const server = emptyServer((sql) => {
      if (!sql.startsWith("CREATE ROLE")) return;
      const error = new pg.DatabaseError(`near ${sql}`, 0, "error");
      error.code = "42601";
      error.internalQuery = sql;
      throw error;
    });
    const database = new TenantDatabase(CONFIG, new FakeTenantSecrets(), ALLOW, server.connect);
    const tenant = testTenant();
    const error = await database.create(tenant).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TenantDatabaseError);
    expect((error as Error).message).toBe(
      `Could not create database ${databaseName(tenant)}: Postgres error 42601`,
    );
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain("SCRAM");
    expect(server.ended()).toBe(1);
  });

  it("stores no secret when the server cannot be reached", async () => {
    const secrets = new FakeTenantSecrets();
    const error = await new TenantDatabase(CONFIG, secrets, ALLOW)
      .create(testTenant())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TenantDatabaseError);
    expect((error as Error).message).toContain("cannot reach the server (ECONNREFUSED)");
    expect(inspect(error, { depth: 10 })).not.toContain(ADMIN_PASSWORD);
    expect(secrets.memory.names()).toEqual([]);
  });

  it("refuses a saved URL it cannot use, without showing it", async () => {
    const secrets = new FakeTenantSecrets();
    const tenant = testTenant();
    await secrets.forTenant(tenant).put(secretName(tenant, "db-url"), "made-up-bad-url");
    const database = new TenantDatabase(CONFIG, secrets, ALLOW, emptyServer().connect);
    const error = await database.create(tenant).catch((e: unknown) => e);
    expect((error as Error).message).toContain("does not hold a usable URL");
    expect(inspect(error)).not.toContain("made-up-bad-url");
  });
});
