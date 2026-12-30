import { randomBytes, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorCode } from "../src/core/error-code.js";
import { FakeTenantSecrets } from "../src/modules/secrets/fake-secret-store.js";
import {
  SecretNotFoundError,
  SecretOwnerError,
} from "../src/modules/secrets/podman-secret-store.js";
import { TenantRef } from "../src/modules/secrets/tenant-ref.js";
import {
  tenantApiAddress,
  TenantApiClient,
  TenantApiError,
  type TenantRequest,
} from "../src/modules/tenants/worker/tenant-api-client.js";
import { type FakeTenant, type FakeTenantApi, startFakeTenantApi } from "./fake-tenant-api.js";

const tenant = TenantRef.of(randomUUID(), "testclient");
const KEY = randomBytes(32).toString("base64url");
const LIMITS: TenantRequest<"limits"> = {
  maxSubResellers: 1,
  maxEsims: null,
  maxUsers: 3,
  maxPackageTemplates: 0,
  customBranding: true,
  customDomain: false,
  apiAccess: true,
  platformUpdatedAt: "2027-01-04T09:00:00.123Z",
  suspended: false,
};

let api: FakeTenantApi;
let fake: FakeTenant;
let secrets: FakeTenantSecrets;

beforeAll(async () => {
  api = await startFakeTenantApi();
});
afterAll(() => api?.close());
beforeEach(async () => {
  fake = api.add(tenant.slug);
  secrets = new FakeTenantSecrets();
  await secrets.forTenant(tenant).put("strata-testclient-service-key", KEY);
});

const client = (timeoutMs = 5_000) => new TenantApiClient(secrets, api.addressOf, timeoutMs);

async function failure(call: Promise<unknown>): Promise<TenantApiError> {
  const error = await call.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TenantApiError);
  // Nothing about the key, the address or the values, however the error is printed.
  expect(inspect(error, { depth: 9 })).not.toMatch(new RegExp(`${KEY}|127\\.0\\.0\\.1|maxEsims`));
  expect((error as Error).cause).toBeUndefined();
  return error as TenantApiError;
}

describe("TenantApiClient", () => {
  it("uses the container's name on the tenant network", () => {
    expect(tenantApiAddress(tenant)).toBe("http://strata-testclient-api:5100");
  });

  it("sends the contract's request with the tenant's own key and the request id", async () => {
    const requestId = randomUUID();
    const answer = await client().call(tenant, "limits", LIMITS, { requestId });
    expect(answer).toMatchObject({ maxUsers: 3, platformUpdatedAt: LIMITS.platformUpdatedAt });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({
      method: "PUT",
      path: "/internal/v1/limits",
      body: LIMITS,
      headers: {
        authorization: `ServiceKey ${KEY}`,
        "x-request-id": requestId,
        "content-type": "application/json",
      },
    });
  });

  it("sends no body on a route that has none", async () => {
    fake.behaviour = (res) => {
      res.end(
        JSON.stringify({
          tenantId: tenant.id,
          appVersion: "dev",
          schemaVersion: "1",
          bootstrappedAt: null,
          liveAt: null,
          suspendedAt: null,
          initialSync: { status: "waiting", requestedAt: null, finishedAt: null, error: null },
          counts: { orgs: 0, users: 0, esims: 0 },
          firstWebhookAt: null,
          firstCdrAt: null,
        }),
      );
    };
    const status = await client().call(tenant, "status", null, { requestId: "r" });
    expect(status.tenantId).toBe(tenant.id);
    expect(fake.calls[0]).toMatchObject({ method: "GET", path: "/internal/v1/status", body: null });
  });

  it.each([
    [500, "tenant_failed", true],
    [503, "tenant_failed", true],
    [401, "tenant_refused", false],
    [404, "tenant_refused", false],
    [409, "tenant_refused", false],
    [422, "tenant_refused", false],
    [202, "tenant_refused", false],
  ])("HTTP %i is %s", async (status, code, mayPass) => {
    fake.fail(status);
    const error = await failure(client().call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(error).toMatchObject({ code, status, mayPass });
    expect(errorCode(error)).toBe(code);
  });

  it("does not follow a redirect, which could take the key elsewhere", async () => {
    const other = api.add("elsewhere");
    fake.behaviour = (res) => {
      res.writeHead(307, { location: "/elsewhere/internal/v1/limits" });
      res.end();
    };
    const error = await failure(client().call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(error).toMatchObject({ code: "tenant_refused", status: 307 });
    expect(other.calls).toEqual([]);
  });

  it.each([
    ["not JSON", "<html>"],
    ["another shape", JSON.stringify({ ok: true })],
  ])("an answer that is %s breaks the contract", async (_name, text) => {
    fake.behaviour = (res) => res.end(text);
    const error = await failure(client().call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(error).toMatchObject({ code: "tenant_bad_answer", mayPass: false });
  });

  it("gives up after the time limit, also when the answer stops halfway", async () => {
    for (const behaviour of [
      () => undefined,
      (res: { write(text: string): unknown }) => void res.write('{"max'),
    ]) {
      fake.behaviour = behaviour;
      const error = await failure(client(150).call(tenant, "limits", LIMITS, { requestId: "r" }));
      expect(error).toMatchObject({ code: "tenant_timeout", mayPass: true });
    }
  });

  it("gives up when the caller does", async () => {
    fake.behaviour = () => undefined;
    const signal = AbortSignal.timeout(100);
    const call = client().call(tenant, "limits", LIMITS, { requestId: "r", signal });
    expect(await failure(call)).toMatchObject({ code: "tenant_timeout", mayPass: true });
  });

  it("a broken or refused connection may pass", async () => {
    fake.behaviour = (res) => res.destroy();
    const broken = await failure(client().call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(broken).toMatchObject({ code: "tenant_unreachable", mayPass: true });
    const nobody = new TenantApiClient(secrets, () => "http://127.0.0.1:1");
    const refused = await failure(nobody.call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(refused).toMatchObject({ code: "tenant_unreachable", mayPass: true });
  });

  it("does not send a request that breaks the contract", async () => {
    const wrong = { ...LIMITS, maxEsims: -1 };
    const error = await failure(client().call(tenant, "limits", wrong, { requestId: "r" }));
    expect(error).toMatchObject({ code: "bad_request", mayPass: false });
    expect(fake.calls).toEqual([]);
  });

  it("does not send a key with the wrong format, and never repeats it", async () => {
    await secrets.forTenant(tenant).rotate("strata-testclient-service-key", `${KEY}\nX-Other: 1`);
    const error = await failure(client().call(tenant, "limits", LIMITS, { requestId: "r" }));
    expect(error).toMatchObject({ code: "bad_service_key", mayPass: false });
    expect(fake.calls).toEqual([]);
  });

  it("passes on a missing key and another tenant's key", async () => {
    const call = () => client().call(tenant, "limits", LIMITS, { requestId: "r" });
    const name = "strata-testclient-service-key";
    await secrets.forTenant(tenant).delete(name);
    await expect(call()).rejects.toThrow(SecretNotFoundError);
    await secrets.forTenant(TenantRef.of(randomUUID(), tenant.slug)).put(name, KEY);
    await expect(call()).rejects.toThrow(SecretOwnerError);
    expect(fake.calls).toEqual([]);
  });
});
