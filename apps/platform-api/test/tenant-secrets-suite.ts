import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SecretStore } from "../src/core/secrets/secret-store.js";
import {
  PodmanTenantSecrets,
  type SecretBackend,
  SecretExistsError,
  SecretNotFoundError,
  SecretOwnerError,
  TenantSecretError,
} from "../src/modules/secrets/podman-secret-store.js";
import { secretName, secretNames } from "../src/modules/secrets/secret-names.js";
import { TenantRef, tenantLabels } from "../src/modules/secrets/tenant-ref.js";
import { TenantSecretValues } from "../src/modules/secrets/tenant-secret-values.js";
import { newEd25519Pem } from "./test-settings.js";

/** A tenant with a random slug that starts with "test". */
export function testTenant(): TenantRef {
  return TenantRef.of(randomUUID(), `test${randomBytes(5).toString("hex")}`);
}

/** The platform's own secrets, with only the key these tests need. */
function platformSecrets(supportKey: string): SecretStore {
  const refuse = async () => {
    throw new Error("not expected in this test");
  };
  return {
    get: async (name) => (name === "SUPPORT_TOKEN_SIGNING_KEY" ? supportKey : refuse()),
    put: refuse,
    rotate: refuse,
    delete: refuse,
  };
}

/** The rules every tenant secret store follows. Run against the fake and against Podman. */
export function describeTenantSecrets(title: string, connect: () => SecretBackend): void {
  describe(title, () => {
    let backend: SecretBackend;
    let tenant: TenantRef;
    let store: SecretStore;
    let name: string;
    const value = () => `made-up-${randomBytes(12).toString("hex")}`;

    beforeEach(() => {
      backend = connect();
      tenant = testTenant();
      store = new PodmanTenantSecrets(backend).forTenant(tenant);
      name = secretName(tenant, "yesim-token");
    });
    // The names hold this test's random slug, so nothing else can match them.
    afterEach(async () => {
      for (const own of secretNames(tenant)) await backend.removeSecret(own);
    });

    it("stores and reads a value exactly, with the tenant's labels", async () => {
      const text = `line 1\nline "2" \\ é {}\n${value()}\n`;
      await store.put(name, text);
      expect(await store.get(name)).toBe(text);
      expect((await backend.inspectSecret(name))!.labels).toEqual({
        "strata.managed": "true",
        "strata.tenant-id": tenant.id,
      });
    });

    it("put fails if the secret exists, and keeps the value", async () => {
      const first = value();
      await store.put(name, first);
      await expect(store.put(name, value())).rejects.toBeInstanceOf(SecretExistsError);
      expect(await store.get(name)).toBe(first);
    });

    it("get and rotate fail if the secret does not exist", async () => {
      await expect(store.get(name)).rejects.toBeInstanceOf(SecretNotFoundError);
      await expect(store.rotate(name, value())).rejects.toBeInstanceOf(SecretNotFoundError);
      expect(await backend.inspectSecret(name)).toBeNull();
    });

    it("rotate replaces the value, keeps the labels and can be repeated", async () => {
      const next = value();
      await store.put(name, value());
      await store.rotate(name, next);
      await store.rotate(name, next);
      expect(await store.get(name)).toBe(next);
      expect((await backend.inspectSecret(name))!.labels).toEqual(tenantLabels(tenant));
    });

    it("delete can be repeated, and the name can be used again", async () => {
      await store.put(name, value());
      await store.delete(name);
      await store.delete(name);
      await expect(store.get(name)).rejects.toBeInstanceOf(SecretNotFoundError);
      await store.put(name, value());
    });

    it.each([
      ["no labels", () => ({})],
      [
        "another tenant's id",
        () => ({ ...tenantLabels(tenant), "strata.tenant-id": randomUUID() }),
      ],
      ["only the tenant id", () => ({ "strata.tenant-id": tenant.id })],
    ])("never reads or changes a secret with %s", async (_what, labels) => {
      const planted = value();
      const wrong = labels();
      await backend.createSecret(name, planted, wrong);
      await expect(store.get(name)).rejects.toBeInstanceOf(SecretOwnerError);
      await expect(store.put(name, value())).rejects.toBeInstanceOf(SecretOwnerError);
      await expect(store.rotate(name, value())).rejects.toBeInstanceOf(SecretOwnerError);
      await expect(store.delete(name)).rejects.toBeInstanceOf(SecretOwnerError);
      expect(await backend.readSecretValue(name)).toBe(planted);
      expect((await backend.inspectSecret(name))!.labels).toEqual(wrong);
    });

    it("refuses names that are not this tenant's", async () => {
      const others = [secretName(testTenant(), "db-url"), `strata-${tenant.slug}-other`, "x", ""];
      for (const other of others) {
        await expect(store.get(other)).rejects.toBeInstanceOf(TenantSecretError);
        await expect(store.put(other, value())).rejects.toBeInstanceOf(TenantSecretError);
        await expect(store.rotate(other, value())).rejects.toBeInstanceOf(TenantSecretError);
        await expect(store.delete(other)).rejects.toBeInstanceOf(TenantSecretError);
      }
    });

    it("refuses an empty or too large value, and never shows a value", async () => {
      const marker = value();
      const failures: unknown[] = [];
      const collect = (call: Promise<unknown>) =>
        call.then(
          () => expect.unreachable(),
          (error: unknown) => failures.push(error),
        );
      await collect(store.put(name, " \n"));
      await collect(store.put(name, marker + "x".repeat(512_000)));
      await collect(store.rotate(name, marker));
      await store.put(name, marker);
      await collect(store.put(name, marker));
      await collect(store.put(`${name}x`, marker));
      expect(failures).toHaveLength(5);
      for (const shown of [...failures, store]) {
        expect(inspect(shown, { depth: 3 })).not.toContain(marker);
      }
    });

    describe("generated values", () => {
      const supportKey = newEd25519Pem();
      let values: TenantSecretValues;
      const read = (purpose: Parameters<typeof secretName>[1]) =>
        store.get(secretName(tenant, purpose));

      beforeEach(() => {
        values = new TenantSecretValues(
          new PodmanTenantSecrets(backend),
          platformSecrets(supportKey),
        );
      });

      it("creates the four secrets in the agreed formats, and repeats without a change", async () => {
        const created = await values.ensure(tenant);
        expect(created).toEqual(
          (
            ["service-key", "service-key-hash", "jwt-signing-key", "platform-public-key"] as const
          ).map((purpose) => ({ name: secretName(tenant, purpose), result: "created" })),
        );
        const key = await read("service-key");
        expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(await read("service-key-hash")).toBe(createHash("sha256").update(key).digest("hex"));
        const jwt = await read("jwt-signing-key");
        expect(jwt).toMatch(/^[0-9a-f]{64}$/);
        const publicKey = await read("platform-public-key");
        expect(publicKey).toMatch(/^-----BEGIN PUBLIC KEY-----\n/);
        expect(createPublicKey(publicKey).equals(createPublicKey(supportKey))).toBe(true);

        const repeated = await values.ensure(tenant);
        expect(repeated.map((r) => r.result)).toEqual(["kept", "kept", "kept", "kept"]);
        expect(await read("service-key")).toBe(key);
        expect(await read("jwt-signing-key")).toBe(jwt);
        for (const secret of [key, jwt]) {
          expect(JSON.stringify([created, repeated])).not.toContain(secret);
        }
      });

      it("corrects a hash or public key that no longer matches", async () => {
        await values.ensure(tenant);
        const newKey = value();
        await store.rotate(secretName(tenant, "service-key"), newKey);
        await store.rotate(secretName(tenant, "platform-public-key"), "old");
        expect((await values.ensure(tenant)).map((r) => r.result)).toEqual([
          "kept",
          "updated",
          "kept",
          "updated",
        ]);
        expect(await read("service-key")).toBe(newKey);
        expect(await read("service-key-hash")).toBe(
          createHash("sha256").update(newKey).digest("hex"),
        );
      });

      it.each([1, 2, 3, 4])("can be repeated after a crash at write %i", async (crashAt) => {
        for (const when of ["before", "after"] as const) {
          for (const own of secretNames(tenant)) await backend.removeSecret(own);
          let writes = 0;
          const crashing: SecretBackend = {
            inspectSecret: (n) => backend.inspectSecret(n),
            readSecretValue: (n) => backend.readSecretValue(n),
            replaceSecret: (n, v, l) => backend.replaceSecret(n, v, l),
            removeSecret: (n) => backend.removeSecret(n),
            createSecret: async (n, v, l) => {
              writes++;
              if (writes === crashAt && when === "before") throw new Error("crash");
              await backend.createSecret(n, v, l);
              if (writes === crashAt) throw new Error("crash");
            },
          };
          const interrupted = new TenantSecretValues(
            new PodmanTenantSecrets(crashing),
            platformSecrets(supportKey),
          );
          await expect(interrupted.ensure(tenant)).rejects.toThrow("crash");
          await values.ensure(tenant);
          expect(await read("service-key-hash")).toBe(
            createHash("sha256")
              .update(await read("service-key"))
              .digest("hex"),
          );
          expect((await values.ensure(tenant)).every((r) => r.result === "kept")).toBe(true);
        }
      });
    });
  });
}
