import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { Test } from "@nestjs/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  TENANT_ENV_SECRET_FILES,
  TENANT_ENV_VALUES,
} from "../../../packages/contracts/src/tenant-env.js";
import { type DeployConfig, DeployNotConfiguredError } from "../src/core/config/deploy-config.js";
import { loadWorkerSettings } from "../src/core/startup.js";
import {
  ContainerDiffersError,
  ContainerOwnerError,
  DEPLOY_ADAPTER,
  type DeployAdapter,
  DeployInputError,
  ServiceStartError,
  type TenantRelease,
} from "../src/modules/deploy/deploy-adapter.js";
import type { DeploymentState } from "../src/modules/deploy/deployment.repository.js";
import { FakeDeployAdapter } from "../src/modules/deploy/fake-deploy-adapter.js";
import {
  checkImageVersion,
  InvalidImageVersionError,
} from "../src/modules/deploy/image-version.js";
import {
  type DeployPodman,
  PodmanDeployAdapter,
} from "../src/modules/deploy/podman-deploy-adapter.js";
import { RemovalGuard, TenantNotRemovableError } from "../src/modules/deploy/removal-guard.js";
import { PodmanError, PodmanTimeoutError } from "../src/modules/deploy/podman/podman-errors.js";
import { SECRET_FILES } from "../src/modules/deploy/tenant-services.js";
import {
  PodmanTenantSecrets,
  SecretOwnerError,
} from "../src/modules/secrets/podman-secret-store.js";
import {
  SECRET_PURPOSES,
  secretName,
  type SecretPurpose,
} from "../src/modules/secrets/secret-names.js";
import { TenantRef, tenantLabels } from "../src/modules/secrets/tenant-ref.js";
import { WorkerModule } from "../src/worker.module.js";
import { FakePodman } from "./fake-podman.js";
import { TempSecretFolder, TEST_VALUES } from "./test-settings.js";

const IMAGE = "ghcr.io/example/esim-tenant-api";
const CONFIG: DeployConfig = {
  podmanSocket: "/none",
  tenantApiImage: IMAGE,
  tenantNetwork: "tenants",
  tenantDbHost: "db",
  tenantDbPort: 5432,
  tenantDbAdminUrl: () => "unused",
};
const TIMING = { startTimeoutMs: 60, stableMs: 20, pollMs: 2, migrateTimeoutMs: 100 };
const RELEASE: TenantRelease = {
  version: "v1.2.3",
  settings: { appUrl: "https://demo.example.com", sftpHost: "sftp.example.com", sftpUser: "demo" },
};

const tenant = TenantRef.of(randomUUID(), "demo");
const PASSWORD = "made-up-database-password-0123456789";
let podman: FakePodman;
let databaseExists: boolean;
let state: DeploymentState | null;

/** Drops a database that is only a flag. */
const database = {
  create: () => Promise.reject(new Error("not expected")),
  drop: async () => {
    podman.changes.push("drop database");
    const removed = databaseExists;
    databaseExists = false;
    return { database: "tenant_demo", databaseRemoved: removed, userRemoved: removed };
  },
};
let adapter: PodmanDeployAdapter;

type DropCall = { dropDatabase?: typeof database.drop };

const adapterFor = (calls: DeployPodman, appEnv: "production" | "development" = "production") =>
  new PodmanDeployAdapter(
    CONFIG,
    appEnv,
    calls,
    new PodmanTenantSecrets(calls as FakePodman),
    { ...database, drop: () => (calls as DropCall).dropDatabase?.() ?? database.drop() },
    new RemovalGuard({ findState: async () => state }),
    TIMING,
  );

const valueOf = (purpose: SecretPurpose) =>
  purpose === "db-url"
    ? `postgresql://tenant_demo:${PASSWORD}@db:5432/tenant_demo`
    : `made-up-${purpose}`;

beforeEach(async () => {
  podman = new FakePodman();
  databaseExists = true;
  state = { status: "failed", provisionedAt: null };
  for (const purpose of SECRET_PURPOSES) {
    if (purpose === "sftp-key") continue;
    await podman.createSecret(secretName(tenant, purpose), valueOf(purpose), tenantLabels(tenant));
  }
  adapter = adapterFor(podman);
});

async function failure(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  const shown = inspect(error, { depth: 10, showHidden: true });
  for (const purpose of SECRET_PURPOSES) expect(shown).not.toContain(valueOf(purpose));
  expect(shown).not.toContain(PASSWORD);
  return error as Error;
}

describe("image version", () => {
  it.each(["v0.0.1", "v1.2.3", "v10.20.30", "586dfd9"])("allows %s everywhere", (version) => {
    expect(() => checkImageVersion(version, "production")).not.toThrow();
  });
  it.each(["dev", "latest"])("allows %s only in development", (version) => {
    expect(() => checkImageVersion(version, "development")).not.toThrow();
    expect(() => checkImageVersion(version, "production")).toThrow(InvalidImageVersionError);
  });
  it.each(["", "1.2.3", "v1.2", "v1.2.3-rc1", "v01.2.3", "586DFD9", "586dfd", "586dfd90", "main"])(
    "refuses %j",
    (version) => {
      expect(() => checkImageVersion(version, "development")).toThrow(InvalidImageVersionError);
    },
  );
  it.each(["v1.2.3\n", "v1.2.3@sha256:x", "dev/../x", "v1.2.3 --privileged"])(
    "refuses %j",
    (version) => {
      expect(() => checkImageVersion(version, "development")).toThrow(InvalidImageVersionError);
    },
  );
});

describe("start", () => {
  it("creates the api and the worker, and repeats without a change", async () => {
    expect(await adapter.start(tenant, RELEASE)).toEqual({
      image: `${IMAGE}:v1.2.3`,
      containers: [
        { service: "api", container: "strata-demo-api", result: "created" },
        { service: "worker", container: "strata-demo-worker", result: "created" },
      ],
    });
    expect(podman.changes).toEqual([
      `pull ${IMAGE}:v1.2.3`,
      "create strata-demo-api",
      "create strata-demo-worker",
      "start strata-demo-api",
      "start strata-demo-worker",
    ]);
    const again = await adapter.start(tenant, RELEASE);
    expect(again.containers.map((c) => c.result)).toEqual(["kept", "kept"]);
    expect(podman.changes).toHaveLength(5);
  });

  it("gives them the names in the contract, and never the service key", async () => {
    await adapter.start(tenant, RELEASE);
    expect(Object.keys(SECRET_FILES).sort()).toEqual([...TENANT_ENV_SECRET_FILES].sort());
    const expected = [...TENANT_ENV_VALUES, ...TENANT_ENV_SECRET_FILES].filter(
      (name) => name !== "SFTP_KEY_FILE",
    );
    for (const { spec } of podman.containers.values()) {
      expect(Object.keys(spec!.env).sort()).toEqual(expected.sort());
      expect(spec).toMatchObject({
        user: "1000:1000",
        network: "tenants",
        restartPolicy: "always",
        env: { TENANT_ID: tenant.id, DATABASE_URL_FILE: "/run/secrets/db_url" },
      });
      const sources = spec!.secrets.map((s) => s.source);
      expect(sources).toHaveLength(6);
      expect(sources).toContain("strata-demo-service-key-hash");
      expect(sources).not.toContain("strata-demo-service-key");
      expect(spec!.secrets.every((s) => s.mode === 0o400 && s.uid === 1000)).toBe(true);
      expect(JSON.stringify(spec)).not.toContain(PASSWORD);
    }
  });

  it("uses an SFTP key instead of a password, but needs exactly one", async () => {
    const [key, password] = [secretName(tenant, "sftp-key"), secretName(tenant, "sftp-password")];
    await podman.createSecret(key, valueOf("sftp-key"), tenantLabels(tenant));
    expect((await failure(adapter.start(tenant, RELEASE))).message).toContain("both exist");
    await podman.removeSecret(password);
    await adapter.start(tenant, RELEASE);
    const env = podman.containers.get("strata-demo-api")!.spec!.env;
    expect(env).toHaveProperty("SFTP_KEY_FILE");
    expect(env).not.toHaveProperty("SFTP_PASSWORD_FILE");
    await podman.removeSecret(key);
    expect((await failure(adapter.start(tenant, RELEASE))).message).toContain("neither exists");
  });

  it("names every missing secret and changes nothing", async () => {
    await podman.removeSecret(secretName(tenant, "db-url"));
    await podman.removeSecret(secretName(tenant, "yesim-token"));
    const error = await failure(adapter.start(tenant, RELEASE));
    expect(error.message).toBe("Missing secrets: strata-demo-db-url, strata-demo-yesim-token");
    expect(podman.changes).toEqual([]);
  });

  it("refuses a secret or container of another tenant and changes nothing", async () => {
    const other = tenantLabels(TenantRef.of(randomUUID(), "demo"));
    podman.plant("strata-demo-worker", other);
    expect(await failure(adapter.start(tenant, RELEASE))).toBeInstanceOf(ContainerOwnerError);
    podman.containers.clear();
    await podman.replaceSecret(secretName(tenant, "yesim-token"), "x", other);
    expect(await failure(adapter.start(tenant, RELEASE))).toBeInstanceOf(SecretOwnerError);
    expect(podman.changes).toEqual([]);
  });

  it("refuses to change containers with another version or settings", async () => {
    await adapter.start(tenant, RELEASE);
    const before = [...podman.changes];
    const others: TenantRelease[] = [
      { ...RELEASE, version: "v1.2.4" },
      { ...RELEASE, settings: { ...RELEASE.settings, sftpUser: "other" } },
    ];
    for (const release of others) {
      expect(await failure(adapter.start(tenant, release))).toBeInstanceOf(ContainerDiffersError);
    }
    expect(podman.changes).toEqual(before);
  });

  it("starts a stopped container again, whatever its old restart count", async () => {
    await adapter.start(tenant, RELEASE);
    podman.set("strata-demo-worker", { status: "exited", restartCount: 7 });
    const { containers } = await adapter.start(tenant, RELEASE);
    expect(containers.map((c) => c.result)).toEqual(["kept", "started"]);
  });

  it("fails when a service restarts while waiting, although it looks running", async () => {
    let looks = 0;
    podman.onInspect = ({ name, status }) => {
      if (name === "strata-demo-worker" && status === "running" && ++looks === 3) {
        podman.set(name, { restartCount: 1 });
      }
    };
    const error = await failure(adapter.start(tenant, RELEASE));
    expect(error).toBeInstanceOf(ServiceStartError);
    expect(error.message).toBe(
      "The worker service did not start: it stopped and was restarted. See the logs of container strata-demo-worker",
    );
    expect([...podman.containers.keys()]).toEqual(["strata-demo-api", "strata-demo-worker"]);
  });

  it("accepts earlier restarts of a container that already runs", async () => {
    await adapter.start(tenant, RELEASE);
    podman.set("strata-demo-api", { restartCount: 4 });
    await adapter.start(tenant, RELEASE);
  });

  it("fails when the api does not become healthy, and leaves the containers", async () => {
    podman.health = "unhealthy";
    const error = await failure(adapter.start(tenant, RELEASE));
    expect(error.message).toContain("The api service did not start: it did not become healthy");
    expect(podman.containers.size).toBe(2);
    podman.health = "healthy";
    await adapter.start(tenant, RELEASE);
  });

  it.each([
    [{ appUrl: "ftp://x" }, "appUrl"],
    [{ appUrl: "https://u:p@example.com" }, "appUrl"],
    [{ sftpHost: "" }, "sftpHost"],
    [{ sftpUser: "a\nb" }, "sftpUser"],
  ])("refuses the settings %j", async (change, name) => {
    const release = { ...RELEASE, settings: { ...RELEASE.settings, ...change } };
    const error = await failure(adapter.start(tenant, release));
    expect(error).toBeInstanceOf(DeployInputError);
    expect(error.message).toContain(name);
    expect(podman.changes).toEqual([]);
  });

  it("fails clearly without a network, or with a moving version in production", async () => {
    podman.networks.clear();
    expect((await failure(adapter.start(tenant, RELEASE))).message).toContain("network tenants");
    const dev = { ...RELEASE, version: "dev" };
    expect(await failure(adapter.start(tenant, dev))).toBeInstanceOf(InvalidImageVersionError);
  });

  it("uses an image that is already on the machine", async () => {
    podman.images.add(`${IMAGE}:dev`);
    await adapterFor(podman, "development").start(tenant, { ...RELEASE, version: "dev" });
    expect(podman.changes[0]).toBe("create strata-demo-api");
  });
});

describe("runMigrate", () => {
  it("runs with the database URL only, returns the version and removes the container", async () => {
    let spec = null;
    podman.onInspect = () => undefined;
    const create = podman.createContainer.bind(podman);
    podman.createContainer = async (s) => {
      spec = s;
      return create(s);
    };
    for (let i = 0; i < 2; i++) {
      expect(await adapter.runMigrate(tenant, "v1.2.3")).toEqual({
        image: `${IMAGE}:v1.2.3`,
        exitCode: 0,
        schemaVersion: "20261222000000_init",
        output: "Schema version: 20261222000000_init",
      });
    }
    expect(spec).toMatchObject({
      command: ["node", "dist/migrate.js"],
      restartPolicy: "no",
      env: { DATABASE_URL_FILE: "/run/secrets/db_url" },
      secrets: [{ source: "strata-demo-db-url" }],
    });
    expect(podman.containers.size).toBe(0);
  });

  it("returns a failure with its output, without the URL or password", async () => {
    podman.exitCode = 1;
    podman.logs = `at ${valueOf("db-url")}\npassword ${PASSWORD}\nSchema version: old\nfailed\n`;
    expect(await adapter.runMigrate(tenant, "v1.2.3")).toEqual({
      image: `${IMAGE}:v1.2.3`,
      exitCode: 1,
      schemaVersion: null,
      output: "at [redacted]\npassword [redacted]\nSchema version: old\nfailed",
    });
  });

  it("lets a run left over from a crash finish before it starts again", async () => {
    podman.plant("strata-demo-migrate", tenantLabels(tenant));
    const waited: string[] = [];
    const wait = podman.waitForExit.bind(podman);
    podman.waitForExit = async (id) => {
      waited.push(id);
      return wait(id);
    };
    const leftover = podman.containers.get("strata-demo-migrate")!.id;
    await adapter.runMigrate(tenant, "v1.2.3");
    expect(waited).toHaveLength(2);
    expect(waited[0]).toBe(leftover);
  });

  it("does not stop a migration that takes too long", async () => {
    podman.waitForExit = async () => {
      throw new PodmanTimeoutError("wait for", "container x", "no answer");
    };
    const error = await failure(adapter.runMigrate(tenant, "v1.2.3"));
    expect(error.message).toContain("still running after 0.1 seconds. It was not stopped");
    expect(podman.containers.has("strata-demo-migrate")).toBe(true);
  });

  it("refuses another tenant's container", async () => {
    podman.plant("strata-demo-migrate", {});
    const error = await failure(adapter.runMigrate(tenant, "v1.2.3"));
    expect(error).toBeInstanceOf(ContainerOwnerError);
    expect(podman.changes).toEqual([]);
  });
});

describe("recreateContainers", () => {
  it("replaces both containers, also with another version, and can be repeated", async () => {
    await adapter.start(tenant, RELEASE);
    for (const version of ["v1.2.3", "v1.3.0", "v1.3.0"]) {
      const before = [...podman.containers.values()].map((c) => c.id);
      const { image, containers } = await adapter.recreateContainers(tenant, {
        ...RELEASE,
        version,
      });
      expect(image).toBe(`${IMAGE}:${version}`);
      expect(containers.map((c) => c.result)).toEqual(["created", "created"]);
      expect(podman.containers.size).toBe(2);
      for (const { id } of podman.containers.values()) expect(before).not.toContain(id);
    }
  });

  it("creates them if there are none", async () => {
    await adapter.recreateContainers(tenant, RELEASE);
    expect(podman.containers.size).toBe(2);
  });

  it("keeps the old containers when something is wrong with the new ones", async () => {
    await adapter.start(tenant, RELEASE);
    const before = [...podman.changes];
    podman.pullImage = async (image) => {
      throw new PodmanError("pull", `image ${image}`, "the download failed");
    };
    const recreate = (release: TenantRelease) =>
      failure(adapter.recreateContainers(tenant, release));
    await recreate({ ...RELEASE, version: "v9.9.9" });
    await recreate({ ...RELEASE, version: "bad" });
    await recreate({ ...RELEASE, settings: { ...RELEASE.settings, appUrl: "" } });
    await podman.removeSecret(secretName(tenant, "db-url"));
    await recreate(RELEASE);
    expect(podman.changes).toEqual(before);
  });

  it("changes nothing if one container is not the tenant's", async () => {
    await adapter.start(tenant, RELEASE);
    podman.set("strata-demo-worker", { labels: {} });
    const before = [...podman.changes];
    const error = await failure(adapter.recreateContainers(tenant, RELEASE));
    expect(error).toBeInstanceOf(ContainerOwnerError);
    expect(podman.changes).toEqual(before);
  });
});

describe("cleanUp", () => {
  const ALL_SECRETS = SECRET_PURPOSES.filter((p) => p !== "sftp-key").map((p) =>
    secretName(tenant, p),
  );

  it("removes containers, then the database, then secrets, and can be repeated", async () => {
    await adapter.start(tenant, RELEASE);
    podman.plant("strata-demo-migrate", tenantLabels(tenant));
    podman.changes.length = 0;
    const names = ["strata-demo-api", "strata-demo-worker", "strata-demo-migrate"];
    expect(await adapter.cleanUp(tenant)).toEqual({
      containers: names,
      database: { database: "tenant_demo", databaseRemoved: true, userRemoved: true },
      secrets: ALL_SECRETS,
    });
    expect(podman.changes).toEqual([
      ...names.flatMap((name) => [`stop ${name}`, `remove ${name}`]),
      "drop database",
    ]);
    expect(podman.containers.size).toBe(0);
    expect(podman.names()).toEqual([]);

    expect(await adapter.cleanUp(tenant)).toEqual({
      containers: [],
      database: { database: "tenant_demo", databaseRemoved: false, userRemoved: false },
      secrets: [],
    });
  });

  it.each([
    ["ready", { status: "ready", provisionedAt: null }],
    ["suspended", { status: "suspended", provisionedAt: null }],
    ["decommissioned", { status: "decommissioned", provisionedAt: null }],
    ["failed but live before", { status: "failed", provisionedAt: new Date() }],
    ["provisioning but live before", { status: "provisioning", provisionedAt: new Date() }],
    ["without a deployment record", null],
  ] as const)("removes nothing of a tenant that is %s", async (_what, current) => {
    await adapter.start(tenant, RELEASE);
    const before = [...podman.changes];
    state = current;
    expect(await failure(adapter.cleanUp(tenant))).toBeInstanceOf(TenantNotRemovableError);
    expect(podman.changes).toEqual(before);
    expect(podman.names()).toEqual([...ALL_SECRETS].sort());
  });

  it("removes nothing if one container or secret is not the tenant's", async () => {
    await adapter.start(tenant, RELEASE);
    const before = [...podman.changes];
    podman.plant("strata-demo-migrate", {});
    expect(await failure(adapter.cleanUp(tenant))).toBeInstanceOf(ContainerOwnerError);
    podman.containers.delete("strata-demo-migrate");
    await podman.replaceSecret(secretName(tenant, "yesim-token"), "x", {});
    expect(await failure(adapter.cleanUp(tenant))).toBeInstanceOf(SecretOwnerError);
    expect(podman.changes).toEqual(before);
    expect(podman.names()).toHaveLength(7);
  });
});

/** Podman, except that the nth change crashes before or after it is done. */
function crashingAt(n: number, when: "before" | "after"): DeployPodman {
  let changes = 0;
  const target = Object.assign(podman, { dropDatabase: database.drop });
  return new Proxy(target, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const changing =
        /^(create|start|stop|remove)Container$|^pullImage$|^removeSecret$|^dropDatabase$/.test(
          String(key),
        );
      return async (...args: unknown[]) => {
        const crash = changing && ++changes === n;
        if (crash && when === "before") throw new Error("crash");
        const result = await value.apply(target, args);
        if (crash) throw new Error("crash");
        return result;
      };
    },
  });
}

describe("after a crash", () => {
  it.each([
    ["start", "before", 5],
    ["start", "after", 5],
    ["runMigrate", "before", 4],
    ["runMigrate", "after", 4],
  ] as const)("%s can be repeated (%s each of its changes)", async (action, when, steps) => {
    const run = (a: DeployAdapter) =>
      action === "start" ? a.start(tenant, RELEASE) : a.runMigrate(tenant, "v1.2.3");
    for (let n = 1; n <= steps; n++) {
      podman.containers.clear();
      podman.images.clear();
      await expect(run(adapterFor(crashingAt(n, when)))).rejects.toThrow("crash");
      await run(adapter);
      const states = [...podman.containers.values()].map((c) => `${c.name} ${c.status}`);
      expect(states).toEqual(
        action === "start" ? ["strata-demo-api running", "strata-demo-worker running"] : [],
      );
    }
    podman.containers.clear();
    podman.images.clear();
    await run(adapterFor(crashingAt(steps + 1, when))); // there are no more changes
  });
});

describe("after a crash in recreate or clean-up", () => {
  it.each(["before", "after"] as const)(
    "recreate can be repeated (%s each change)",
    async (when) => {
      // pull the new image, stop and remove two, create two, start two
      for (let n = 1; n <= 9; n++) {
        podman.containers.clear();
        podman.images.clear();
        await adapter.start(tenant, RELEASE);
        const next = { ...RELEASE, version: "v1.3.0" };
        await expect(
          adapterFor(crashingAt(n, when)).recreateContainers(tenant, next),
        ).rejects.toThrow("crash");
        await adapter.recreateContainers(tenant, next);
        const images = [...podman.containers.values()].map((c) => `${c.spec!.image} ${c.status}`);
        expect(images).toEqual(Array(2).fill(`${IMAGE}:v1.3.0 running`));
      }
    },
  );

  it.each(["before", "after"] as const)(
    "clean-up can be repeated (%s each change)",
    async (when) => {
      // stop and remove two containers, drop the database, remove seven secrets
      for (let n = 1; n <= 12; n++) {
        for (const purpose of SECRET_PURPOSES) {
          if (purpose === "sftp-key") continue;
          const name = secretName(tenant, purpose);
          await podman.replaceSecret(name, valueOf(purpose), tenantLabels(tenant));
        }
        databaseExists = true;
        await adapter.start(tenant, RELEASE);
        await expect(adapterFor(crashingAt(n, when)).cleanUp(tenant)).rejects.toThrow("crash");
        await adapter.cleanUp(tenant);
        expect([podman.containers.size, podman.names().length, databaseExists]).toEqual([
          0,
          0,
          false,
        ]);
      }
    },
  );
});

describe("FakeDeployAdapter", () => {
  it("answers like the real one, and can fail once", async () => {
    const fake = new FakeDeployAdapter();
    expect((await fake.createDatabase(tenant)).databaseResult).toBe("created");
    expect((await fake.createDatabase(tenant)).databaseResult).toBe("kept");
    expect(await fake.runMigrate(tenant, "v1.2.3")).toMatchObject({ exitCode: 0 });
    fake.failNext("start", new Error("made-up"));
    await expect(fake.start(tenant, RELEASE)).rejects.toThrow("made-up");
    expect((await fake.start(tenant, RELEASE)).containers).toHaveLength(2);
    await expect(fake.start(tenant, { ...RELEASE, version: "v2.0.0" })).rejects.toBeInstanceOf(
      ContainerDiffersError,
    );
    await fake.recreateContainers(tenant, { ...RELEASE, version: "v2.0.0" });
    await fake.start(tenant, { ...RELEASE, version: "v2.0.0" });
    expect((await fake.cleanUp(tenant)).containers).toHaveLength(2);
    expect((await fake.cleanUp(tenant)).containers).toEqual([]);
    await fake.createDatabase(tenant);
    expect((await fake.dropDatabase(tenant)).databaseRemoved).toBe(true);
    expect((await fake.dropDatabase(tenant)).databaseRemoved).toBe(false);
    expect(fake.calls).toHaveLength(13);
  });
});

it("is wired into the worker, and says so when deploys are not set up", async () => {
  const folder = new TempSecretFolder();
  const settings = loadWorkerSettings({ ...TEST_VALUES, ...folder.writeAll() });
  const module = await Test.createTestingModule({
    imports: [WorkerModule.forRoot(settings)],
  }).compile();
  try {
    const real = module.get<DeployAdapter>(DEPLOY_ADAPTER, { strict: false });
    const calls = [
      () => real.createDatabase(tenant),
      () => real.dropDatabase(tenant),
      () => real.runMigrate(tenant, "v1.2.3"),
      () => real.start(tenant, RELEASE),
      () => real.recreateContainers(tenant, RELEASE),
      () => real.cleanUp(tenant),
    ];
    for (const call of calls) await expect(call()).rejects.toBeInstanceOf(DeployNotConfiguredError);
  } finally {
    await module.close();
    folder.remove();
  }
});
