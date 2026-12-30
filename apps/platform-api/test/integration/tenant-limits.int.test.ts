import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import type {
  Prisma,
  SubscriptionStatus,
  TenantStatus,
} from "../../src/generated/prisma/client.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { TENANT_MESSAGES } from "../../src/modules/tenants/tenants.service.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
let counter = 0;
const next = () => (counter += 1);
const newRequestId = () => `limits-${next()}`;

/** Limits, suspend and resume, up to the message for the worker. Nothing here sends it on. */
describe("a tenant's limits and status", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;
  /** The owner in a session that has not confirmed a 2FA code. */
  let ownerWithoutMfa: Jar;

  const mark = async () => {
    const { rows } = await t.client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'tenant-limits'",
    );
    return rows[0]!.n;
  };

  beforeAll(async () => {
    t = await startAuthApp();
    prisma = t.app.get(PrismaService);
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.22.${next()}`);
    }
    const second = await t.createStaff({ role: "owner" });
    ownerWithoutMfa = await t.signIn(second, `198.18.22.${next()}`);
    // The next 2FA code: each works once.
    t.clock.advance({ seconds: 30 });
    for (const role of ROLES) {
      const reply = await t.post(
        "/auth/mfa",
        { code: staff[role].code() },
        { cookies: jars[role] },
      );
      if (reply.status >= 300) throw new Error(`/auth/mfa answered ${reply.status}`);
    }
  });

  afterAll(async () => {
    await t?.close();
  });

  const send = (
    as: PlatformRole | Jar | null,
    method: string,
    path: string,
    body?: unknown,
    requestId?: string,
  ) =>
    t.request(method, path, {
      cookies: typeof as === "string" ? jars[as] : (as ?? undefined),
      body,
      requestId,
    });

  const errorOf = (reply: Reply) => reply.body.error as { code: string; message: string };

  interface TenantOptions {
    readonly status?: TenantStatus;
    readonly limits?: Partial<Prisma.TenantLimitUncheckedCreateInput> | null;
    readonly subscription?: SubscriptionStatus;
    readonly live?: boolean;
  }

  async function createTenant(options: TenantOptions = {}): Promise<string> {
    const { status = "active", limits = {}, subscription, live = true } = options;
    const { id: tenantId } = await prisma.tenant.create({
      data: {
        name: "Test tenant",
        slug: `testlimits${next()}`,
        status,
        ownerName: "Test Owner",
        ownerEmail: "owner@example.com",
        createdById: staff.owner.id,
      },
    });
    if (limits) {
      const updatedAt = new Date("2027-01-01T00:00:00.000Z");
      await prisma.tenantLimit.create({ data: { tenantId, maxEsims: 5, updatedAt, ...limits } });
    }
    await prisma.tenantDeployment.create({
      data: { tenantId, status: "ready", provisionedAt: live ? new Date() : null },
    });
    if (subscription) {
      const plan = await prisma.subscriptionPlan.create({
        data: {
          code: `L_PLAN_${next()}`,
          name: "Pro",
          price: "10",
          billingInterval: "monthly",
          isolationTier: "dedicated_server",
        },
      });
      await prisma.tenantSubscription.create({
        data: {
          tenantId,
          planId: plan.id,
          status: subscription,
          startsAt: new Date(),
          createdById: staff.owner.id,
        },
      });
    }
    return tenantId;
  }

  /** updated_at exactly as stored, with microseconds. */
  async function storedTime(tenantId: string): Promise<string> {
    const { rows } = await t.client.query<{ at: string }>(
      `SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
       FROM tenant_limit WHERE tenant_id = $1`,
      [tenantId],
    );
    return rows[0]!.at;
  }

  async function messagesOf(tenantId: string) {
    const { rows } = await t.client.query<{ data: unknown; singleton_key: string }>(
      `SELECT data, singleton_key FROM pgboss.job
       WHERE name = 'tenant-limits' AND data->>'tenantId' = $1`,
      [tenantId],
    );
    return rows;
  }

  async function auditOf(requestId: string) {
    const { rows } = await t.client.query<{
      action: string;
      platform_user_id: string;
      tenant_id: string;
      details: Record<string, unknown>;
    }>(
      `SELECT action, platform_user_id::text, tenant_id::text, details
       FROM platform_audit_event WHERE request_id = $1 ORDER BY created_at`,
      [requestId],
    );
    return rows;
  }

  // In order: until here no worker has ever run on this database.
  describe("before the worker has created the queue", () => {
    it("answers 503 and saves nothing", async () => {
      const id = await createTenant();
      const requestId = newRequestId();
      const reply = await send("owner", "POST", `/tenants/${id}/suspend`, undefined, requestId);
      expect(reply.status).toBe(503);
      expect(errorOf(reply)).toEqual({ code: "unavailable", message: TENANT_MESSAGES.queueDown });
      expect((await send("owner", "GET", `/tenants/${id}`)).body.status).toBe("active");
      expect(await auditOf(requestId)).toEqual([]);

      const worker = new QueueConnection(t.db.url, "worker");
      await worker.onApplicationBootstrap();
      await worker.onModuleDestroy();
      expect((await send("owner", "POST", `/tenants/${id}/suspend`)).status).toBe(200);
    });
  });

  describe("who may use them", () => {
    const allowed = { owner: 200, operator: 200, support: 403, billing: 200 };
    it.each<[string, string, TenantStatus, boolean, unknown?]>([
      ["PATCH", "limits", "active", false, { maxEsims: 7 }],
      ["POST", "suspend", "active", true],
      ["POST", "resume", "suspended", true],
    ])("%s /tenants/:id/%s", async (method, name, status, needsMfa, body) => {
      for (const role of ROLES) {
        const path = `/tenants/${await createTenant({ status })}/${name}`;
        const reply = await send(role, method, path, body);
        expect({ role, status: reply.status }).toEqual({ role, status: allowed[role] });
        if (reply.status === 403) expect(errorOf(reply).code).toBe("forbidden");
      }
      const path = `/tenants/${await createTenant({ status })}/${name}`;
      expect((await send(null, method, path, body)).status).toBe(401);
      const withoutMfa = await send(ownerWithoutMfa, method, path, body);
      expect(withoutMfa.status).toBe(needsMfa ? 403 : 200);
      if (needsMfa) expect(errorOf(withoutMfa).code).toBe("mfa_required");
    });
  });

  describe("limits", () => {
    it("changes only the given limits, marks them custom, and sends and audits it", async () => {
      const id = await createTenant({ limits: { maxUsers: 3, customDomain: true } });
      const requestId = newRequestId();
      const body = { maxEsims: null, apiAccess: true, maxUsers: 3 };
      const reply = await send("billing", "PATCH", `/tenants/${id}/limits`, body, requestId);
      expect(reply.status).toBe(200);
      const updatedAt = t.clock.now().toISOString();
      expect(reply.body.limits).toEqual({
        maxSubResellers: null,
        maxEsims: null,
        maxUsers: 3,
        maxPackageTemplates: null,
        maxStorageGb: null,
        customBranding: false,
        customDomain: true,
        apiAccess: true,
        isCustom: true,
        updatedAt,
      });
      expect(reply.body.syncStatus).toBe("waiting");
      const row = await prisma.tenantLimit.findUniqueOrThrow({ where: { tenantId: id } });
      expect(row.updatedById).toBe(staff.billing.id);
      expect(await messagesOf(id)).toEqual([{ data: { tenantId: id }, singleton_key: id }]);

      const [event, ...others] = await auditOf(requestId);
      expect(others).toEqual([]);
      expect(event).toMatchObject({
        action: "limit.update",
        platform_user_id: staff.billing.id,
        tenant_id: id,
        details: { platformUpdatedAt: updatedAt },
      });
      expect(event!.details.before).toEqual({ maxEsims: 5, apiAccess: false, isCustom: false });
      expect(event!.details.after).toEqual({ maxEsims: null, apiAccess: true, isCustom: true });
    });

    it("saves, sends and audits nothing when nothing is different", async () => {
      const id = await createTenant();
      const before = await storedTime(id);
      for (const body of [{}, { maxEsims: 5, maxUsers: null }]) {
        const requestId = newRequestId();
        const reply = await send("owner", "PATCH", `/tenants/${id}/limits`, body, requestId);
        expect(reply.status).toBe(200);
        expect(reply.body.limits).toMatchObject({ isCustom: false });
        expect(await auditOf(requestId)).toEqual([]);
      }
      expect(await storedTime(id)).toBe(before);
      expect(await messagesOf(id)).toEqual([]);
    });

    it.each<[string, unknown]>([
      ["an unknown field", { maxAgents: 6 }],
      ["isCustom", { isCustom: false }],
      ["a negative limit", { maxEsims: -1 }],
      ["a limit the database cannot hold", { maxEsims: 2_147_483_648 }],
      ["a limit as text", { maxEsims: "5" }],
      ["a feature of null", { apiAccess: null }],
      ["a missing body", undefined],
    ])("refuses %s", async (_name, body) => {
      const reply = await send("owner", "PATCH", `/tenants/${await createTenant()}/limits`, body);
      expect(reply.status).toBe(422);
      expect(errorOf(reply).code).toBe("invalid_input");
    });

    it("can be changed while the tenant is suspended, and stays suspended", async () => {
      const id = await createTenant({ status: "suspended" });
      const reply = await send("owner", "PATCH", `/tenants/${id}/limits`, { maxEsims: 9 });
      expect(reply.status).toBe(200);
      expect(reply.body.status).toBe("suspended");
    });
  });

  describe("suspend and resume", () => {
    it.each<[TenantStatus, SubscriptionStatus | undefined, TenantStatus]>([
      ["active", "active", "active"],
      ["trial", "trial", "trial"],
      ["active", "past_due", "active"],
      ["active", undefined, "active"],
      ["trial", "ended", "active"],
    ])("from %s with a subscription that is %s: resumes to %s", async (from, subscription, to) => {
      const id = await createTenant({ status: from, subscription });
      const requestIds = [newRequestId(), newRequestId()] as const;
      const path = `/tenants/${id}`;
      const suspended = await send("operator", "POST", `${path}/suspend`, undefined, requestIds[0]);
      expect(suspended.status).toBe(200);
      expect(suspended.body).toMatchObject({ status: "suspended", syncStatus: "waiting" });
      const first = await storedTime(id);
      const resumed = await send("operator", "POST", `${path}/resume`, undefined, requestIds[1]);
      expect(resumed.status).toBe(200);
      expect(resumed.body).toMatchObject({ status: to, syncStatus: "waiting" });
      // The clock stands still, so the second change is exactly 1 ms later.
      const second = await storedTime(id);
      expect(Date.parse(second) - Date.parse(first)).toBe(1);

      expect(await messagesOf(id)).toHaveLength(2);
      const [suspend] = await auditOf(requestIds[0]);
      expect(suspend).toMatchObject({
        action: "tenant.suspend",
        tenant_id: id,
        platform_user_id: staff.operator.id,
        details: { before: { status: from }, after: { status: "suspended" } },
      });
      const [resume] = await auditOf(requestIds[1]);
      expect(resume).toMatchObject({
        action: "tenant.resume",
        details: { before: { status: "suspended" }, after: { status: to } },
      });
    });

    it("does not change who last edited the limits, or make them custom", async () => {
      const id = await createTenant();
      await send("owner", "POST", `/tenants/${id}/suspend`);
      const row = await prisma.tenantLimit.findUniqueOrThrow({ where: { tenantId: id } });
      expect(row).toMatchObject({ updatedById: null, isCustom: false });
    });

    it("refuses the wrong status", async () => {
      const cases: [TenantStatus, string, string][] = [
        ["suspended", "suspend", TENANT_MESSAGES.notRunning],
        ["provisioning", "suspend", TENANT_MESSAGES.notRunning],
        ["active", "resume", TENANT_MESSAGES.notSuspended],
        ["trial", "resume", TENANT_MESSAGES.notSuspended],
        ["provisioning", "resume", TENANT_MESSAGES.notSuspended],
      ];
      for (const [status, action, message] of cases) {
        const id = await createTenant({ status });
        const reply = await send("owner", "POST", `/tenants/${id}/${action}`);
        expect({ status, action, code: reply.status }).toEqual({ status, action, code: 409 });
        expect(errorOf(reply)).toEqual({ code: "conflict", message });
        expect(await messagesOf(id)).toEqual([]);
      }
    });

    it.each(["suspend", "resume"])("two at once: only one %s succeeds", async (action) => {
      const id = await createTenant({ status: action === "suspend" ? "active" : "suspended" });
      const replies = await Promise.all(
        [1, 2].map(() => send("owner", "POST", `/tenants/${id}/${action}`)),
      );
      expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
      expect(await messagesOf(id)).toHaveLength(1);
    });
  });

  it("refuses every change of a cancelled or deleted tenant", async () => {
    for (const status of ["cancelled", "deleted"] as const) {
      const id = await createTenant({ status });
      const before = await storedTime(id);
      for (const [method, name, body] of [
        ["PATCH", "limits", { maxEsims: 9 }],
        ["POST", "suspend", undefined],
        ["POST", "resume", undefined],
      ] as const) {
        const reply = await send("owner", method, `/tenants/${id}/${name}`, body);
        expect(reply.status).toBe(409);
        expect(errorOf(reply).message).toBe(TENANT_MESSAGES.closed);
      }
      expect(await storedTime(id)).toBe(before);
      expect(await messagesOf(id)).toEqual([]);
    }
  });

  it("answers 409 for a tenant without limits, and 404 for an unknown one", async () => {
    const id = await createTenant({ limits: null });
    const noLimits = await send("owner", "POST", `/tenants/${id}/suspend`);
    expect(noLimits.status).toBe(409);
    expect(errorOf(noLimits).message).toBe(TENANT_MESSAGES.noLimits);
    for (const unknown of [randomUUID(), "acme"]) {
      for (const [method, name, body] of [
        ["PATCH", "limits", {}],
        ["POST", "suspend", undefined],
        ["POST", "resume", undefined],
      ] as const) {
        const reply = await send("owner", method, `/tenants/${unknown}/${name}`, body);
        expect(reply.status).toBe(404);
      }
    }
  });

  describe("updated_at", () => {
    it("moves forward by 1 ms when the clock is behind, in whole milliseconds", async () => {
      const id = await createTenant();
      // Later than the clock, with microseconds, as now() in the database stores it.
      await t.client.query(
        "UPDATE tenant_limit SET updated_at = '2028-06-01T00:00:00.123456Z' WHERE tenant_id = $1",
        [id],
      );
      await send("owner", "PATCH", `/tenants/${id}/limits`, { maxEsims: 6 });
      expect(await storedTime(id)).toBe("2028-06-01T00:00:00.124000Z");
      await send("owner", "POST", `/tenants/${id}/suspend`);
      expect(await storedTime(id)).toBe("2028-06-01T00:00:00.125000Z");
      await send("owner", "POST", `/tenants/${id}/resume`);
      expect(await storedTime(id)).toBe("2028-06-01T00:00:00.126000Z");
    });

    it("is not moved by saving the confirmed value or by changing the tenant's details", async () => {
      const id = await createTenant();
      const before = await storedTime(id);
      await prisma.tenantLimit.update({
        where: { tenantId: id },
        data: { confirmedUpdatedAt: new Date() },
      });
      await send("owner", "PATCH", `/tenants/${id}`, { name: "Renamed" });
      expect(await storedTime(id)).toBe(before);
    });
  });

  describe("syncStatus", () => {
    const at = new Date("2027-01-01T00:00:00.000Z");
    const old = new Date("2026-12-01T00:00:00.000Z");
    it.each<[string, TenantOptions, string | null]>([
      ["never confirmed", {}, "waiting"],
      ["an older value confirmed", { limits: { confirmedUpdatedAt: old } }, "waiting"],
      ["the newest value confirmed", { limits: { confirmedUpdatedAt: at } }, "in_sync"],
      ["not live yet", { live: false }, null],
      ["cancelled", { status: "cancelled" }, null],
      ["no limits", { limits: null }, null],
    ])("%s", async (_name, options, expected) => {
      const id = await createTenant(options);
      const { body } = await send("support", "GET", `/tenants/${id}`);
      expect(body.syncStatus).toBe(expected);
      expect(JSON.stringify(body)).not.toContain("confirmedUpdatedAt");
    });
  });

  it("a rollback leaves no change, no message and no audit row", async () => {
    const id = await createTenant();
    const before = await storedTime(id);
    const messages = await mark();
    const writer = t.app.get(AuditWriter);
    const append = writer.append.bind(writer);
    const requestId = newRequestId();
    // Fails after everything was written, the audit row included.
    writer.append = async (tx, event) => {
      await append(tx, event);
      throw new Error("made-up failure");
    };
    try {
      const body = { maxEsims: 9 };
      for (const reply of [
        await send("owner", "PATCH", `/tenants/${id}/limits`, body, requestId),
        await send("owner", "POST", `/tenants/${id}/suspend`, undefined, requestId),
      ]) {
        expect(reply.status).toBe(500);
      }
    } finally {
      writer.append = append;
    }
    expect((await send("owner", "GET", `/tenants/${id}`)).body).toMatchObject({
      status: "active",
      limits: { maxEsims: 5, isCustom: false },
    });
    expect(await storedTime(id)).toBe(before);
    expect(await mark()).toBe(messages);
    expect(await auditOf(requestId)).toEqual([]);
  });
});
