import { randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueSender } from "../../src/core/queue/queue-sender.js";
import { QueueWorker } from "../../src/core/queue/queue-worker.js";
import type { TenantStatus } from "../../src/generated/prisma/client.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { PodmanUnavailableError } from "../../src/modules/deploy/podman/podman-errors.js";
import { FakeTenantSecrets } from "../../src/modules/secrets/fake-secret-store.js";
import { TenantRef } from "../../src/modules/secrets/tenant-ref.js";
import { LimitsPush } from "../../src/modules/tenants/worker/limits-push.js";
import { LimitsSweep } from "../../src/modules/tenants/worker/limits-sweep.js";
import { LimitsWorker } from "../../src/modules/tenants/worker/limits-worker.js";
import { TenantApiClient } from "../../src/modules/tenants/worker/tenant-api-client.js";
import { type FakeTenant, type FakeTenantApi, startFakeTenantApi } from "../fake-tenant-api.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";
import { waitFor } from "./provisioning-setup.js";

/**
 * The real API and the real worker code, with a server on this machine that plays the
 * tenants. The queue's own waiting time is skipped by changing start_after.
 */
let t: AuthApp;
let prisma: PrismaService;
let api: FakeTenantApi;
let connection: QueueConnection;
let sender: QueueSender;
let queue: QueueWorker;
let push: LimitsPush;
let sweep: LimitsSweep;
let staff: TestStaff;
let jar: Record<string, string>;
let logged: string[];
const secrets = new FakeTenantSecrets();
const keys: string[] = [];
let counter = 0;

beforeAll(async () => {
  t = await startAuthApp();
  prisma = t.app.get(PrismaService);
  api = await startFakeTenantApi();
  connection = new QueueConnection(t.db.url, "worker");
  await connection.onApplicationBootstrap();
  sender = new QueueSender(connection);
  queue = new QueueWorker(connection);
  const client = new TenantApiClient(secrets, api.addressOf);
  push = new LimitsPush(prisma, t.app.get(AuditWriter), client);
  sweep = new LimitsSweep(prisma, sender);

  staff = await t.createStaff({ role: "owner" });
  jar = await t.signIn(staff, "198.18.23.1");
  t.clock.advance({ seconds: 30 });
  await t.post("/auth/mfa", { code: staff.code() }, { cookies: jar });
});

afterAll(async () => {
  await connection?.onModuleDestroy();
  await api?.close();
  await t?.close();
});

beforeEach(async () => {
  await t.client.query("DELETE FROM pgboss.job WHERE name LIKE 'tenant-limits%'");
  logged = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation((text: unknown) => {
      logged.push(`${method}: ${String(text)}`);
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of keys) expect(logged.join("\n")).not.toContain(key);
});

interface TestTenant {
  readonly id: string;
  readonly ref: TenantRef;
  readonly fake: FakeTenant;
  readonly keyName: string;
  readonly key: string;
}

async function createTenant({
  status = "active" as TenantStatus,
  live = true,
  deletedAt = null as Date | null,
} = {}): Promise<TestTenant> {
  const slug = `testpush${(counter += 1)}`;
  const { id } = await prisma.tenant.create({
    data: {
      name: "Test tenant",
      slug,
      status,
      deletedAt,
      ownerName: "Test Owner",
      ownerEmail: "owner@example.com",
      createdById: staff.id,
      deployment: { create: { status: "ready", provisionedAt: live ? new Date() : null } },
      limit: { create: { maxEsims: 5, maxStorageGb: 7 } },
    },
  });
  const ref = TenantRef.of(id, slug);
  const key = randomBytes(32).toString("base64url");
  const keyName = `strata-${slug}-service-key`;
  keys.push(key);
  await secrets.forTenant(ref).put(keyName, key);
  return { id, ref, fake: api.add(slug), key, keyName };
}

async function change(tenant: TestTenant, action: "suspend" | "resume" | { maxEsims: number }) {
  const path = `/tenants/${tenant.id}`;
  const reply =
    typeof action === "string"
      ? await t.request("POST", `${path}/${action}`, { cookies: jar })
      : await t.request("PATCH", `${path}/limits`, { cookies: jar, body: action });
  expect(reply.status).toBe(200);
  return reply.body as { limits: { updatedAt: string }; syncStatus: string };
}

async function syncStatus(tenant: TestTenant) {
  return (await t.request("GET", `/tenants/${tenant.id}`, { cookies: jar })).body.syncStatus;
}

const inSync = (tenant: TestTenant) =>
  waitFor("the tenant to be in sync", async () => (await syncStatus(tenant)) === "in_sync");

async function pushEvents(tenant: TestTenant) {
  const rows = await prisma.platformAuditEvent.findMany({
    where: { tenantId: tenant.id, action: { startsWith: "tenant.limits_" } },
    orderBy: { createdAt: "asc" },
  });
  return rows.map(({ action, details, platformUserId, requestId }) => ({
    action,
    details: details as Record<string, unknown>,
    platformUserId,
    requestId,
  }));
}

async function messages(tenant: TestTenant) {
  const { rows } = await t.client.query<{ state: string }>(
    `SELECT state::text FROM pgboss.job WHERE name = 'tenant-limits' AND data->>'tenantId' = $1
     ORDER BY created_on`,
    [tenant.id],
  );
  return rows.map((row) => row.state);
}

const skipRetryWait = () =>
  t.client.query(
    "UPDATE pgboss.job SET start_after = now() WHERE name = 'tenant-limits' AND state = 'retry'",
  );

async function withWorker(work: (worker: LimitsWorker) => Promise<void>, canReach = true) {
  const worker = new LimitsWorker(queue, push, sweep, canReach);
  await worker.onApplicationBootstrap();
  try {
    await work(worker);
  } finally {
    await worker.onModuleDestroy();
  }
}

describe("with the worker running", () => {
  it("a limits change reaches the tenant, and is confirmed and audited", async () => {
    const tenant = await createTenant();
    await withWorker(async () => {
      const { limits, syncStatus: before } = await change(tenant, { maxEsims: 9 });
      expect(before).toBe("waiting");
      await inSync(tenant);
      const [call, ...others] = tenant.fake.calls;
      expect(others).toEqual([]);
      expect(call!.headers.authorization).toBe(`ServiceKey ${tenant.key}`);
      // max_storage_gb is not in the contract.
      expect(call!.body).toEqual({
        maxSubResellers: null,
        maxEsims: 9,
        maxUsers: null,
        maxPackageTemplates: null,
        customBranding: false,
        customDomain: false,
        apiAccess: false,
        platformUpdatedAt: limits.updatedAt,
        suspended: false,
      });
      expect(await pushEvents(tenant)).toEqual([
        {
          action: "tenant.limits_pushed",
          details: { actor: "system", platformUpdatedAt: limits.updatedAt },
          platformUserId: null,
          requestId: call!.headers["x-request-id"],
        },
      ]);
    });
  });

  it("suspend then resume quickly: the tenant ends up resumed", async () => {
    const tenant = await createTenant();
    await withWorker(async () => {
      await change(tenant, "suspend");
      await inSync(tenant);
      expect(tenant.fake.stored!.suspendedAt).not.toBeNull();
      await change(tenant, "resume");
      await change(tenant, "suspend");
      await change(tenant, "resume");
      await inSync(tenant);
      expect(tenant.fake.stored!.suspendedAt).toBeNull();
    });
  });

  it("two changes while a push is running are both kept, and the last one arrives", async () => {
    const tenant = await createTenant();
    const other = await createTenant();
    let open = () => {};
    tenant.fake.gate = new Promise((resolve) => (open = resolve));
    await withWorker(async () => {
      const first = await change(tenant, { maxEsims: 1 });
      await waitFor("the first push", async () => tenant.fake.calls.length === 1);
      await change(tenant, { maxEsims: 2 });
      const last = await change(tenant, "suspend");
      // Another tenant is not held up by it.
      await change(other, { maxEsims: 3 });
      await inSync(other);
      expect(tenant.fake.calls).toHaveLength(1);
      expect(await messages(tenant)).toEqual(["active", "created", "created"]);

      open();
      await inSync(tenant);
      expect(tenant.fake.stored).toMatchObject({
        maxEsims: 2,
        platformUpdatedAt: last.limits.updatedAt,
        suspendedAt: expect.any(String) as string,
      });
      expect(tenant.fake.mostAtOnce).toBe(1);
      // The first push confirmed only what it sent, not the changes made meanwhile.
      const events = await pushEvents(tenant);
      expect(events.map((e) => e.details.platformUpdatedAt)).toEqual([
        first.limits.updatedAt,
        last.limits.updatedAt,
      ]);
      // The third message finds nothing left to send.
      await waitFor("the messages to finish", async () =>
        (await messages(tenant)).every((state) => state === "completed"),
      );
      expect(tenant.fake.calls).toHaveLength(2);
    });
  });

  it("two changes while a push waits to retry are both kept, and the last one arrives", async () => {
    const tenant = await createTenant();
    tenant.fake.fail(503);
    await withWorker(async () => {
      await change(tenant, { maxEsims: 1 });
      await waitFor("the retry", async () => (await messages(tenant))[0] === "retry");
      tenant.fake.behaviour = null;
      await change(tenant, { maxEsims: 2 });
      await change(tenant, { maxEsims: 3 });
      await inSync(tenant);
      expect(tenant.fake.stored).toMatchObject({ maxEsims: 3 });
    });
  });

  it("the tenant is down, then back: the change arrives by the queue's own retry", async () => {
    const tenant = await createTenant();
    tenant.fake.behaviour = (res) => res.destroy();
    await withWorker(async () => {
      await change(tenant, "suspend");
      await waitFor("the retry", async () => (await messages(tenant))[0] === "retry");
      expect(await syncStatus(tenant)).toBe("waiting");
      expect(await pushEvents(tenant)).toEqual([]);
      tenant.fake.behaviour = null;
      await skipRetryWait();
      await inSync(tenant);
      expect(tenant.fake.stored!.suspendedAt).not.toBeNull();
    });
    expect(logged.join("\n")).toContain("tenant_unreachable");
  });

  it("stops without waiting for a tenant that never answers, and loses nothing", async () => {
    const tenant = await createTenant();
    tenant.fake.behaviour = () => undefined;
    await withWorker(async () => {
      await change(tenant, { maxEsims: 1 });
      await waitFor("the push", async () => tenant.fake.calls.length === 1);
    });
    await waitFor("the retry", async () => (await messages(tenant))[0] === "retry");
  });

  it("without deploy settings it takes no messages, and has no schedule", async () => {
    const schedules = async () =>
      (await t.client.query("SELECT 1 FROM pgboss.schedule WHERE name = 'tenant-limits-sweep'"))
        .rows.length;
    const tenant = await createTenant();
    await withWorker(async () => expect(await schedules()).toBe(1));
    await withWorker(async () => {
      expect(await schedules()).toBe(0);
      await change(tenant, { maxEsims: 1 });
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(await messages(tenant)).toEqual(["created"]);
      expect(tenant.fake.calls).toEqual([]);
    }, false);
  });
});

describe("the job every 10 minutes", () => {
  /** Only tenants of this test: earlier ones may still be waiting. */
  const sweptFor = async (tenants: TestTenant[]) => {
    await sweep.run();
    return Promise.all(tenants.map(async (tenant) => (await messages(tenant)).length));
  };

  it("sends again only to live tenants that are still waiting", async () => {
    const waiting = await createTenant();
    const suspended = await createTenant({ status: "suspended" });
    const done = await createTenant();
    await push.run(done.id);
    // Stored with microseconds, as the database's now() does; the tenant confirmed the rest.
    await t.client.query(
      `UPDATE tenant_limit SET updated_at = date_trunc('milliseconds', updated_at)
         + interval '456 microseconds' WHERE tenant_id = $1`,
      [done.id],
    );
    const others = [
      done,
      await createTenant({ live: false }),
      await createTenant({ status: "provisioning" }),
      await createTenant({ status: "cancelled" }),
      await createTenant({ status: "deleted", deletedAt: new Date() }),
    ];
    expect(await sweptFor([waiting, suspended])).toEqual([1, 1]);
    for (const tenant of others) expect(await messages(tenant)).toEqual([]);
  });

  it("delivers a change after the queue gave up on it", async () => {
    const tenant = await createTenant();
    tenant.fake.fail(500);
    await change(tenant, { maxEsims: 4 });
    await expect(push.run(tenant.id)).rejects.toThrow("tenant_failed");
    await t.client.query("DELETE FROM pgboss.job WHERE name = 'tenant-limits'");
    tenant.fake.behaviour = null;
    await sweep.run();
    await withWorker(() => inSync(tenant));
    expect(tenant.fake.stored).toMatchObject({ maxEsims: 4 });
  });
});

describe("one push", () => {
  it("sends nothing to a tenant that is not live, is closed, or has everything", async () => {
    const done = await createTenant();
    await push.run(done.id);
    await push.run(done.id);
    expect(done.fake.calls).toHaveLength(1);
    expect(await pushEvents(done)).toHaveLength(1);
    for (const options of [
      { live: false },
      { status: "provisioning" as const },
      { status: "cancelled" as const },
      { status: "deleted" as const, deletedAt: new Date() },
    ]) {
      const tenant = await createTenant(options);
      await push.run(tenant.id);
      expect(tenant.fake.calls).toEqual([]);
    }
  });

  it.each<[string, (tenant: TestTenant) => unknown, string, number | null]>([
    ["401", ({ fake }) => fake.fail(401), "tenant_refused", 401],
    ["422", ({ fake }) => fake.fail(422), "tenant_refused", 422],
    ["409", ({ fake }) => fake.fail(409), "tenant_refused", 409],
    [
      "an answer that breaks the contract",
      ({ fake }) => (fake.behaviour = (res) => res.end("{}")),
      "tenant_bad_answer",
      200,
    ],
    [
      "a missing service key",
      ({ ref, keyName }) => secrets.forTenant(ref).delete(keyName),
      "SecretNotFoundError",
      null,
    ],
  ])("%s: logged and audited once per change, then works once fixed", async (...args) => {
    const [, breakIt, reason, status] = args;
    const tenant = await createTenant();
    await breakIt(tenant);
    const first = await change(tenant, { maxEsims: 6 });
    await push.run(tenant.id);
    await push.run(tenant.id);
    expect(await syncStatus(tenant)).toBe("waiting");
    const refused = (updatedAt: string) => ({
      action: "tenant.limits_push_refused",
      details: { actor: "system", platformUpdatedAt: updatedAt, reason, status },
      platformUserId: null,
      requestId: expect.any(String) as string,
    });
    expect(await pushEvents(tenant)).toEqual([refused(first.limits.updatedAt)]);
    expect(logged.filter((line) => line.startsWith("error:"))).toHaveLength(1);

    const second = await change(tenant, { maxEsims: 7 });
    await push.run(tenant.id);
    expect(await pushEvents(tenant)).toEqual([
      refused(first.limits.updatedAt),
      refused(second.limits.updatedAt),
    ]);

    tenant.fake.behaviour = null;
    if (status === null) await secrets.forTenant(tenant.ref).put(tenant.keyName, tenant.key);
    await push.run(tenant.id);
    expect(await syncStatus(tenant)).toBe("in_sync");
    expect(tenant.fake.stored).toMatchObject({ maxEsims: 7 });
  });

  it("is not confirmed when the tenant keeps newer values", async () => {
    const tenant = await createTenant();
    await push.run(tenant.id);
    tenant.fake.stored = { ...tenant.fake.stored!, platformUpdatedAt: "2099-01-01T00:00:00.000Z" };
    await change(tenant, { maxEsims: 8 });
    await push.run(tenant.id);
    expect(await syncStatus(tenant)).toBe("waiting");
    expect((await pushEvents(tenant)).at(-1)).toMatchObject({
      action: "tenant.limits_push_refused",
      details: { reason: "tenant_has_other_values" },
    });
  });

  it("is not confirmed when the tenant did not take over the suspend", async () => {
    const tenant = await createTenant();
    const { limits } = await change(tenant, "suspend");
    tenant.fake.behaviour = (res) =>
      res.end(
        JSON.stringify({
          ...tenant.fake.calls.at(-1)!.body,
          platformUpdatedAt: limits.updatedAt,
          suspendedAt: null,
          limitsSyncedAt: limits.updatedAt,
        }),
      );
    await push.run(tenant.id);
    expect(await syncStatus(tenant)).toBe("waiting");
  });

  it("is tried again when Podman cannot be reached, without an audit row", async () => {
    const tenant = await createTenant();
    const down = new LimitsPush(prisma, t.app.get(AuditWriter), {
      call: () => Promise.reject(new PodmanUnavailableError("read", "secret x", "no answer")),
    });
    await expect(down.run(tenant.id)).rejects.toThrow(PodmanUnavailableError);
    expect(await pushEvents(tenant)).toEqual([]);
  });
});
