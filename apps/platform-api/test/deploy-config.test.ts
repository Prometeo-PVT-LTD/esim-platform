import { inspect } from "node:util";
import { Test } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiModule } from "../src/api.module.js";
import {
  DEPLOY_CONFIG,
  DEPLOY_VARIABLES,
  DeployConfigError,
  loadDeployConfig,
} from "../src/core/config/deploy-config.js";
import { loadSettings, loadWorkerSettings, StartupSettingsError } from "../src/core/startup.js";
import { DEPLOY_ADAPTER } from "../src/modules/deploy/deploy-adapter.js";
import { PodmanClient } from "../src/modules/deploy/podman/podman-client.js";
import { MaintenanceModule } from "../src/modules/maintenance/maintenance.module.js";
import { TENANT_SECRETS } from "../src/modules/secrets/podman-secret-store.js";
import { WorkerModule } from "../src/worker.module.js";
import { TempSecretFolder, TEST_VALUES } from "./test-settings.js";

const PASSWORD = "made-up-admin-password";
const ADMIN_URL = `postgresql://strata_provisioner:${PASSWORD}@127.0.0.1:5435/postgres`;

let folder: TempSecretFolder;
let valid: Record<string, string>;

beforeEach(() => {
  folder = new TempSecretFolder();
  valid = {
    PODMAN_SOCKET: "/run/podman/podman.sock",
    TENANT_API_IMAGE: "ghcr.io/example/esim-tenant-api",
    TENANT_NETWORK: "strata-tenants",
    TENANT_DB_HOST: "tenant-postgres",
    TENANT_DB_PORT: "5432",
    TENANT_DB_ADMIN_URL_FILE: folder.write("admin_url", `${ADMIN_URL}\n`),
  };
});
afterEach(() => folder.remove());

function problemsFor(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadDeployConfig(env);
  } catch (error) {
    if (error instanceof DeployConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe("loadDeployConfig", () => {
  it("loads all six settings into a read-only object", () => {
    const config = loadDeployConfig(valid)!;
    expect(config).toMatchObject({
      podmanSocket: "/run/podman/podman.sock",
      tenantApiImage: "ghcr.io/example/esim-tenant-api",
      tenantNetwork: "strata-tenants",
      tenantDbHost: "tenant-postgres",
      tenantDbPort: 5432,
    });
    expect(config.tenantDbAdminUrl()).toBe(ADMIN_URL);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("is null when none are set, or all are blank", () => {
    expect(loadDeployConfig({})).toBeNull();
    const blank = Object.fromEntries(DEPLOY_VARIABLES.map((name) => [name, " "]));
    expect(loadDeployConfig(blank)).toBeNull();
  });

  it.each(DEPLOY_VARIABLES)("names every missing setting when only %s is set", (only) => {
    const missing = DEPLOY_VARIABLES.filter((name) => name !== only);
    expect(problemsFor({ [only]: valid[only] })).toEqual(missing.map((name) => `${name}: missing`));
  });

  it.each([
    ["PODMAN_SOCKET", "podman.sock"],
    ["TENANT_API_IMAGE", "esim-tenant-api"],
    ["TENANT_API_IMAGE", "ghcr.io/example/esim-tenant-api:v1.0.0"],
    ["TENANT_API_IMAGE", "ghcr.io/example/esim-tenant-api@sha256:abc"],
    ["TENANT_API_IMAGE", "ghcr.io/example/$(id)"],
    ["TENANT_NETWORK", "bad network"],
    ["TENANT_NETWORK", "-x"],
    ["TENANT_DB_HOST", "bad host"],
    ["TENANT_DB_HOST", "host/path"],
    ["TENANT_DB_PORT", "0"],
    ["TENANT_DB_PORT", "65536"],
    ["TENANT_DB_PORT", "54.32"],
  ])("rejects %s=%s without repeating the value", (name, value) => {
    const problems = problemsFor({ ...valid, [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(new RegExp(`^${name}: must be `));
    expect(problems[0]).not.toContain(value);
  });

  it.each(["localhost/esim-tenant-api", "localhost:5000/esim-tenant-api"])(
    "accepts the image %s",
    (image) => {
      expect(loadDeployConfig({ ...valid, TENANT_API_IMAGE: image })!.tenantApiImage).toBe(image);
    },
  );

  it.each([
    `mysql://u:${PASSWORD}@h/db`,
    `postgresql://:${PASSWORD}@h/db`,
    "postgresql://made-up-admin-password@h/db",
    `postgresql://u:${PASSWORD}@h`,
    PASSWORD,
  ])("rejects a wrong admin URL without showing it", (url) => {
    const problems = problemsFor({
      ...valid,
      TENANT_DB_ADMIN_URL_FILE: folder.write("bad_url", url),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^TENANT_DB_ADMIN_URL_FILE: must hold a postgresql/);
    expect(problems[0]).not.toContain(PASSWORD);
  });

  it("never shows the admin password when printed or serialised", () => {
    const config = loadDeployConfig(valid);
    const shown = [JSON.stringify(config), inspect(config, { depth: 5, showHidden: true })];
    for (const text of shown) expect(text).not.toContain(PASSWORD);
  });
});

describe("worker and API settings", () => {
  it("starts the worker without deploy settings, and deploy calls then fail clearly", async () => {
    const settings = loadWorkerSettings({ ...TEST_VALUES, ...folder.writeAll() });
    expect(settings.deploy).toBeNull();
    const module = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(settings)],
    }).compile();
    try {
      expect(module.get(DEPLOY_CONFIG, { strict: false })).toBeNull();
      await expect(module.get(PodmanClient, { strict: false }).version()).rejects.toThrow(
        /^Tenant deploys are not set up\. Set PODMAN_SOCKET, .*TENANT_DB_ADMIN_URL_FILE/,
      );
    } finally {
      await module.close();
    }
  });

  it("lists shared and deploy problems in one startup message", () => {
    try {
      loadWorkerSettings({ APP_ENV: "production", TENANT_NETWORK: "strata-tenants" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StartupSettingsError);
      const { message } = error as Error;
      expect(message).toContain("ADMIN_ALLOWED_IPS: list at least one");
      expect(message).toContain("DATABASE_URL_FILE: missing");
      expect(message).toContain("PODMAN_SOCKET: missing");
      expect(message).not.toContain("TENANT_NETWORK");
    }
  });

  it("needs ADMIN_APP_ORIGIN in the worker too, with or without deploy settings", () => {
    const shared = { ...TEST_VALUES, ...folder.writeAll() };
    expect(loadWorkerSettings({ ...shared, ...valid })).toMatchObject({
      config: { ADMIN_APP_ORIGIN: TEST_VALUES.ADMIN_APP_ORIGIN },
      deploy: { tenantNetwork: "strata-tenants" },
    });
    for (const deploy of [{}, valid]) {
      expect(() =>
        loadWorkerSettings({ ...shared, ...deploy, ADMIN_APP_ORIGIN: undefined }),
      ).toThrow(/ADMIN_APP_ORIGIN: set the admin app's address/);
    }
  });

  it("pauses the clean-up of secrets unless the setting is exactly false", () => {
    const env = { ...TEST_VALUES, ...folder.writeAll() };
    const load = (value?: string) => loadWorkerSettings({ ...env, SECRET_CLEANUP_PAUSED: value });
    for (const value of [undefined, "", "true"]) {
      expect(load(value).secretCleanupPaused).toBe(true);
    }
    expect(load("false").secretCleanupPaused).toBe(false);
    for (const value of ["fasle", "FALSE", "False", " false", "no", "0", "TRUE"]) {
      expect(() => load(value)).toThrow("SECRET_CLEANUP_PAUSED: must be true or false");
    }
  });

  it("turns the clean-up of secrets on only with deploy settings and when not paused", () => {
    const forRoot = vi.spyOn(MaintenanceModule, "forRoot");
    const env = { ...TEST_VALUES, ...folder.writeAll() };
    const byDefault = loadWorkerSettings({ ...env, ...valid });
    const settings = loadWorkerSettings({ ...env, ...valid, SECRET_CLEANUP_PAUSED: "false" });
    for (const [given, secretCleanup] of [
      [settings, true],
      [byDefault, false],
      [{ ...settings, secretCleanupPaused: true }, false],
      [{ ...settings, deploy: null }, false],
      [{ ...settings, secretCleanupPaused: undefined }, false],
    ] as const) {
      WorkerModule.forRoot(given);
      expect(forRoot).toHaveBeenLastCalledWith({ secretCleanup });
    }
    forRoot.mockRestore();
  });

  it("stops the worker, but not the API, when only some are set", () => {
    const env = { ...TEST_VALUES, ...folder.writeAll(), PODMAN_SOCKET: valid.PODMAN_SOCKET };
    expect(() => loadWorkerSettings(env)).toThrow(StartupSettingsError);
    expect(loadSettings(env)).not.toHaveProperty("deploy");
  });

  it("gives the API no Podman client, deploy settings, tenant secrets or deploy adapter", async () => {
    const env = { ...TEST_VALUES, ...valid, ...folder.writeAll() };
    const module = await Test.createTestingModule({
      imports: [ApiModule.forRoot(loadSettings(env))],
    }).compile();
    try {
      for (const token of [PodmanClient, DEPLOY_CONFIG, TENANT_SECRETS, DEPLOY_ADAPTER]) {
        expect(() => module.get(token, { strict: false })).toThrow();
      }
    } finally {
      await module.close();
    }
  });
});
