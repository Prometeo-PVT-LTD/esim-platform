import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { Test } from "@nestjs/testing";
import { describe, expect, it } from "vitest";
import { DeployNotConfiguredError } from "../src/core/config/deploy-config.js";
import { loadWorkerSettings } from "../src/core/startup.js";
import { PodmanError } from "../src/modules/deploy/podman/podman-errors.js";
import {
  FakeTenantSecrets,
  InMemorySecretBackend,
} from "../src/modules/secrets/fake-secret-store.js";
import {
  PodmanTenantSecrets,
  SecretExistsError,
  TENANT_SECRETS,
  type TenantSecrets,
} from "../src/modules/secrets/podman-secret-store.js";
import { secretName, secretNames } from "../src/modules/secrets/secret-names.js";
import {
  belongsToTenant,
  InvalidTenantRefError,
  TenantRef,
  tenantLabels,
} from "../src/modules/secrets/tenant-ref.js";
import { publicKeyPem, TenantSecretValues } from "../src/modules/secrets/tenant-secret-values.js";
import { WorkerModule } from "../src/worker.module.js";
import { describeTenantSecrets, testTenant } from "./tenant-secrets-suite.js";
import { TempSecretFolder, TEST_VALUES } from "./test-settings.js";

describeTenantSecrets("tenant secrets in memory", () => new InMemorySecretBackend());

describe("TenantRef", () => {
  const id = randomUUID();

  it.each(["abc", "acme", "a1b2", `a${"b".repeat(31)}`])("accepts the slug %s", (slug) => {
    expect(TenantRef.of(id, slug)).toMatchObject({ id, slug });
  });

  it.each([
    "",
    "ab",
    `a${"b".repeat(32)}`,
    "1abc",
    "Acme",
    "ac-me",
    "ac_me",
    "acme\n",
    " acme",
    "acmé",
    "acme;drop",
    "../acme",
    "$(id)",
    'a"b',
  ])("refuses the slug %j without repeating it", (slug) => {
    try {
      TenantRef.of(id, slug);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidTenantRefError);
      if (slug.length > 2) expect((error as Error).message).not.toContain(slug);
    }
  });

  it.each(["", "abc", `${id}x`, `${id}\n`])("refuses the id %j", (bad) => {
    expect(() => TenantRef.of(bad, "acme")).toThrow(InvalidTenantRefError);
  });

  it("writes the id in lowercase, so labels always match", () => {
    const upper = TenantRef.of(id.toUpperCase(), "acme");
    expect(upper.id).toBe(id);
    expect(belongsToTenant(tenantLabels(TenantRef.of(id, "acme")), upper)).toBe(true);
  });
});

describe("secret names", () => {
  it("are strata-<slug>-<purpose>", () => {
    expect(secretNames(TenantRef.of(randomUUID(), "acme"))).toEqual([
      "strata-acme-db-url",
      "strata-acme-yesim-token",
      "strata-acme-sftp-key",
      "strata-acme-sftp-password",
      "strata-acme-jwt-signing-key",
      "strata-acme-platform-public-key",
      "strata-acme-service-key",
      "strata-acme-service-key-hash",
    ]);
  });
});

describe("PodmanSecretStore", () => {
  it("says the secret exists when the name is taken just after the check", async () => {
    const tenant = testTenant();
    const memory = new InMemorySecretBackend();
    const name = secretName(tenant, "db-url");
    let first = true;
    const inspectSecret = memory.inspectSecret.bind(memory);
    memory.inspectSecret = async (n) => {
      if (!first) return inspectSecret(n);
      first = false;
      await memory.createSecret(name, "other", tenantLabels(tenant));
      return null;
    };
    const store = new PodmanTenantSecrets(memory).forTenant(tenant);
    await expect(store.put(name, "mine")).rejects.toBeInstanceOf(SecretExistsError);
    expect(await store.get(name)).toBe("other");
  });

  it("passes on other Podman errors", async () => {
    const memory = new InMemorySecretBackend();
    memory.createSecret = async (name) => {
      throw new PodmanError("create", `secret ${name}`, "Podman answered with HTTP 500", 500);
    };
    const tenant = testTenant();
    const store = new PodmanTenantSecrets(memory).forTenant(tenant);
    await expect(store.put(secretName(tenant, "db-url"), "x")).rejects.toBeInstanceOf(PodmanError);
  });

  it("keeps tenants apart", async () => {
    const [a, b] = [testTenant(), testTenant()];
    const secrets = new FakeTenantSecrets();
    await secrets.forTenant(a).put(secretName(a, "db-url"), "a");
    await secrets.forTenant(b).put(secretName(b, "db-url"), "b");
    await secrets.forTenant(a).delete(secretName(a, "db-url"));
    expect(secrets.memory.names()).toEqual([secretName(b, "db-url")]);
  });
});

it("does not quote a support key it cannot read", () => {
  const marker = "made-up-broken-key";
  try {
    publicKeyPem(marker);
    expect.unreachable();
  } catch (error) {
    expect(inspect(error, { depth: 5 })).not.toContain(marker);
  }
});

it("is wired into the worker, and says so when deploys are not set up", async () => {
  const folder = new TempSecretFolder();
  const settings = loadWorkerSettings({ ...TEST_VALUES, ...folder.writeAll() });
  const module = await Test.createTestingModule({
    imports: [WorkerModule.forRoot(settings)],
  }).compile();
  try {
    const tenant = testTenant();
    const store = module.get<TenantSecrets>(TENANT_SECRETS, { strict: false }).forTenant(tenant);
    await expect(store.get(secretName(tenant, "db-url"))).rejects.toBeInstanceOf(
      DeployNotConfiguredError,
    );
    await expect(
      module.get(TenantSecretValues, { strict: false }).ensure(tenant),
    ).rejects.toBeInstanceOf(DeployNotConfiguredError);
  } finally {
    await module.close();
    folder.remove();
  }
});
