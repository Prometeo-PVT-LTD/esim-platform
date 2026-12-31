import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DeployConfig } from "../../src/core/config/deploy-config.js";
import { TenantDatabase } from "../../src/modules/deploy/database/tenant-database.js";
import { ServiceStartError } from "../../src/modules/deploy/deploy-adapter.js";
import {
  containerNames,
  PodmanDeployAdapter,
} from "../../src/modules/deploy/podman-deploy-adapter.js";
import type { DeploymentState } from "../../src/modules/deploy/deployment.repository.js";
import { RemovalGuard } from "../../src/modules/deploy/removal-guard.js";
import { PodmanClient } from "../../src/modules/deploy/podman/podman-client.js";
import { PodmanTenantSecrets } from "../../src/modules/secrets/podman-secret-store.js";
import { secretName, secretNames } from "../../src/modules/secrets/secret-names.js";
import { TenantRef } from "../../src/modules/secrets/tenant-ref.js";
import { testTenant } from "../tenant-secrets-suite.js";
import { needImage, podman, podmanSocket } from "./podman-test.js";
import { startTenantPostgres, type TenantPostgres } from "./tenant-postgres.js";

// Real containers from a tiny stand-in for the tenant image (test/fixtures/fake-tenant).
// Everything has a random test name and is removed at the end.
const BASE_IMAGE = "docker.io/library/node:22.23.5-slim";
const FIXTURE = fileURLToPath(new URL("../fixtures/fake-tenant", import.meta.url));
const RUN = `strata-test${randomBytes(4).toString("hex")}`;
const IMAGE = `localhost/${RUN}/fake-tenant`;
const NETWORK = `${RUN}-net`;

/** Builds the stand-in image with Podman's API. */
async function buildImage(): Promise<void> {
  const { stdout: files } = await promisify(execFile)("tar", ["-c", "-C", FIXTURE, "."], {
    encoding: "buffer",
    env: { ...process.env, COPYFILE_DISABLE: "1" }, // no extra files from macOS
  });
  const query = new URLSearchParams({ t: `${IMAGE}:dev`, dockerfile: "Containerfile" });
  const output = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        socketPath: podmanSocket!,
        method: "POST",
        path: `/v4.0.0/libpod/build?${query}`,
        headers: { Host: "podman", "Content-Type": "application/x-tar" },
        agent: false,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve(text));
      },
    );
    req.on("error", reject);
    req.end(files);
  });
  if (output.includes('"error"')) throw new Error(`The test image was not built: ${output}`);
}

describe.skipIf(!podmanSocket)("deploying to a real Podman", () => {
  const client = new PodmanClient(podmanSocket ?? null);
  const secrets = new PodmanTenantSecrets(client);
  const tenants: TenantRef[] = [];
  let removeBase = async () => {};
  let postgres: TenantPostgres;
  const states = new Map<string, DeploymentState>();
  const guard = new RemovalGuard({ findState: async (id) => states.get(id) ?? null });

  const config = (): DeployConfig => ({
    podmanSocket: podmanSocket!,
    tenantApiImage: IMAGE,
    tenantNetwork: NETWORK,
    tenantDbHost: postgres.host,
    tenantDbPort: postgres.port,
    tenantDbAdminUrl: () => postgres.adminUrl,
  });
  const adapter = (timing = {}) =>
    new PodmanDeployAdapter(
      config(),
      "development",
      client,
      secrets,
      new TenantDatabase(config(), secrets, guard),
      guard,
      { startTimeoutMs: 30_000, stableMs: 1500, pollMs: 200, migrateTimeoutMs: 30_000, ...timing },
    );
  const release = (sftpUser = "demo") => ({
    version: "dev",
    settings: { appUrl: "https://demo.example.com", sftpHost: "sftp.example.com", sftpUser },
  });

  /** A tenant with all its secrets. Returns every value, to check that none is shown. */
  async function newTenant(databaseUser = "demo") {
    const tenant = testTenant();
    tenants.push(tenant);
    const store = secrets.forTenant(tenant);
    const password = randomBytes(16).toString("hex");
    const values = [password];
    for (const name of secretNames(tenant)) {
      if (name === secretName(tenant, "sftp-key")) continue;
      const value =
        name === secretName(tenant, "db-url")
          ? `postgresql://${databaseUser}:${password}@db/x`
          : `made-up-${randomBytes(12).toString("hex")}`;
      values.push(value);
      await store.put(name, value);
    }
    return { tenant, values };
  }

  beforeAll(async () => {
    removeBase = await needImage(client, BASE_IMAGE);
    await buildImage();
    await podman("POST", "/networks/create", { name: NETWORK, driver: "bridge" });
    postgres = await startTenantPostgres();
  });

  afterAll(async () => {
    for (const tenant of tenants) {
      for (const name of containerNames(tenant)) await client.removeContainer(name);
      for (const name of secretNames(tenant)) await client.removeSecret(name);
    }
    await postgres?.remove();
    await podman("DELETE", `/networks/${NETWORK}`);
    await podman("DELETE", `/images/${encodeURIComponent(`${IMAGE}:dev`)}`);
    await removeBase();
  });

  it.concurrent("starts a healthy api and worker, twice, without showing a secret", async () => {
    const { tenant, values } = await newTenant();
    const first = await adapter().start(tenant, release());
    expect(first.containers.map((c) => c.result)).toEqual(["created", "created"]);
    const second = await adapter().start(tenant, release());
    expect(second.containers.map((c) => c.result)).toEqual(["kept", "kept"]);

    let shown = JSON.stringify([first, second]);
    for (const { container } of first.containers) {
      const logs = await client.containerLogs(container);
      expect(logs.match(/mode=400 uid=1000/g)).toHaveLength(6);
      expect(logs).toContain(
        "files: db_url jwt_signing_key platform_public_key service_key_hash sftp_password yesim_token\n",
      );
      const details = await podman("GET", `/containers/${container}/json`);
      const { HostConfig: host, Mounts: mounts, NetworkSettings: network } = JSON.parse(details);
      expect(mounts).toEqual([]); // above all not the volume with the worker's socket
      expect(host.RestartPolicy.Name).toBe("always");
      expect(host.Privileged).toBe(false);
      expect(host.PortBindings ?? {}).toEqual({});
      expect(Object.keys(network.Networks)).toEqual([NETWORK]);
      shown += logs + details;
    }
    for (const value of values) expect(shown).not.toContain(value);
  });

  it.concurrent("notices a worker that keeps crashing, and leaves its logs", async () => {
    const { tenant } = await newTenant();
    const error = await adapter()
      .start(tenant, release("worker-crashes"))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceStartError);
    expect(error).toMatchObject({ service: "worker" });
    expect((error as Error).message).toContain("it stopped and was restarted");
    expect(await client.containerLogs((error as ServiceStartError).container)).toContain("files:");
  });

  it.concurrent("fails when the api never becomes healthy, and can be tried again", async () => {
    const { tenant } = await newTenant();
    for (let i = 0; i < 2; i++) {
      await expect(
        adapter({ startTimeoutMs: 3000 }).start(tenant, release("api-unhealthy")),
      ).rejects.toMatchObject({ service: "api", name: "ServiceStartError" });
    }
    expect((await client.inspectContainer(`strata-${tenant.slug}-api`))?.status).toBe("running");
  });

  it.concurrent("runs the migrate command with only the database URL, twice", async () => {
    const { tenant } = await newTenant();
    for (let i = 0; i < 2; i++) {
      const result = await adapter().runMigrate(tenant, "dev");
      expect(result).toMatchObject({ exitCode: 0, schemaVersion: "20261222000000_init" });
      expect(result.output).toContain("files: db_url\nvariables: DATABASE_URL_FILE\n");
    }
    expect(await client.inspectContainer(`strata-${tenant.slug}-migrate`)).toBeNull();
  });

  it.concurrent("returns a failed migration with its output, and hides a leaked URL", async () => {
    const failed = await newTenant("fails");
    expect(await adapter().runMigrate(failed.tenant, "dev")).toMatchObject({
      exitCode: 1,
      schemaVersion: null,
      output: expect.stringContaining("Migration failed: made-up reason"),
    });
    const leaking = await newTenant("leaks");
    const { output } = await adapter().runMigrate(leaking.tenant, "dev");
    expect(output).toContain("connecting to [redacted] with [redacted]");
    for (const value of leaking.values) expect(output).not.toContain(value);
  });

  it.concurrent("lets a slow migration finish, then runs again", async () => {
    const { tenant } = await newTenant("slow");
    await expect(adapter({ migrateTimeoutMs: 500 }).runMigrate(tenant, "dev")).rejects.toThrow(
      /still running after 0\.5 seconds/,
    );
    expect(await adapter().runMigrate(tenant, "dev")).toMatchObject({ exitCode: 0 });
  });

  it.concurrent("uses a changed secret only after the containers are recreated", async () => {
    const { tenant } = await newTenant();
    const store = secrets.forTenant(tenant);
    const name = secretName(tenant, "yesim-token");
    const print = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
    const prints = async () => {
      const logs = await client.containerLogs(`strata-${tenant.slug}-worker`);
      return /YESIM_TOKEN_FILE .*print=(\w+)/.exec(logs)?.[1];
    };
    const old = await store.get(name);
    await adapter().start(tenant, release());
    await store.rotate(name, "made-up-new-token");
    await adapter().start(tenant, release());
    expect(await prints()).toBe(print(old));

    for (let i = 0; i < 2; i++) {
      const { containers } = await adapter().recreateContainers(tenant, release());
      expect(containers.map((c) => c.result)).toEqual(["created", "created"]);
      expect(await prints()).toBe(print("made-up-new-token"));
    }
  });

  it.concurrent("cleans up everything of one tenant and nothing of another", async () => {
    const [gone, stays] = await Promise.all([newTenant(), newTenant()]);
    for (const { tenant } of [gone, stays]) {
      states.set(tenant.id, { status: "provisioning", provisionedAt: null });
      await secrets.forTenant(tenant).delete(secretName(tenant, "db-url"));
      await adapter().createDatabase(tenant);
      await adapter().start(tenant, release());
    }
    const left = async (tenant: TenantRef) => ({
      containers: (
        await Promise.all(containerNames(tenant).map((n) => client.inspectContainer(n)))
      ).filter((c) => c?.status === "running").length,
      secrets: (await Promise.all(secretNames(tenant).map((n) => client.inspectSecret(n)))).filter(
        Boolean,
      ).length,
    });
    expect(await left(gone.tenant)).toEqual({ containers: 2, secrets: 7 });

    // Live before: refused, although an upgrade set it to "failed".
    states.set(gone.tenant.id, { status: "failed", provisionedAt: new Date() });
    await expect(adapter().cleanUp(gone.tenant)).rejects.toThrow("it has been live");
    // The same slug under another id finds only things that are not its own.
    const other = TenantRef.of(randomUUID(), gone.tenant.slug);
    states.set(other.id, { status: "failed", provisionedAt: null });
    await expect(adapter().cleanUp(other)).rejects.toThrow("Nothing was changed");
    expect(await left(gone.tenant)).toEqual({ containers: 2, secrets: 7 });

    states.set(gone.tenant.id, { status: "failed", provisionedAt: null });
    const cleaned = await adapter().cleanUp(gone.tenant);
    expect(cleaned.containers).toHaveLength(2);
    expect(cleaned.secrets).toHaveLength(7);
    expect(cleaned.database).toMatchObject({ databaseRemoved: true, userRemoved: true });
    for (const value of gone.values) expect(JSON.stringify(cleaned)).not.toContain(value);
    expect(await left(gone.tenant)).toEqual({ containers: 0, secrets: 0 });
    expect(await adapter().cleanUp(gone.tenant)).toMatchObject({ containers: [], secrets: [] });

    expect(await left(stays.tenant)).toEqual({ containers: 2, secrets: 7 });
    expect(await adapter().createDatabase(stays.tenant)).toMatchObject({ databaseResult: "kept" });
  });

  it.concurrent("says when an image cannot be found", async () => {
    const { tenant } = await newTenant();
    // "latest" was not built, and the registry "localhost" does not answer.
    await expect(adapter().start(tenant, { ...release(), version: "latest" })).rejects.toThrow(
      `Podman could not pull image ${IMAGE}:latest`,
    );
  });
});
