import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import {
  copyPlanLimits,
  PlanNotFoundError,
  PlanRetiredError,
} from "../../src/modules/plans/copy-plan-limits.js";
import { PLAN_MESSAGES } from "../../src/modules/plans/plans.service.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
let counter = 0;
const next = () => (counter += 1);
const newRequestId = () => `plans-${next()}`;

/** A body for POST /plans with only the required fields. */
const newPlan = (changes: Record<string, unknown> = {}) => ({
  code: `PLAN_${next()}`,
  name: "Starter",
  price: "199.5",
  billingInterval: "monthly",
  isolationTier: "dedicated_server",
  maxSubResellers: 10,
  maxEsims: 5000,
  maxUsers: null,
  maxPackageTemplates: 0,
  maxStorageGb: 50,
  ...changes,
});

describe("plans", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;

  beforeAll(async () => {
    t = await startAuthApp();
    prisma = t.app.get(PrismaService);
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.20.${next()}`);
    }
  });

  afterAll(async () => {
    await t?.close();
  });

  const send = (
    role: PlatformRole | null,
    method: string,
    path: string,
    body?: unknown,
    requestId?: string,
  ) => t.request(method, path, { cookies: role ? jars[role] : undefined, body, requestId });

  async function createPlan(changes: Record<string, unknown> = {}): Promise<{ id: string }> {
    const reply = await send("owner", "POST", "/plans", newPlan(changes));
    expect(reply.status).toBe(201);
    return reply.body as { id: string };
  }

  async function auditOf(requestId: string) {
    const { rows } = await t.client.query<{
      action: string;
      platform_user_id: string;
      details: Record<string, unknown>;
    }>(
      `SELECT action, platform_user_id::text, details FROM platform_audit_event
       WHERE request_id = $1 ORDER BY created_at`,
      [requestId],
    );
    return rows;
  }

  async function createTenant(): Promise<string> {
    const tenant = await prisma.tenant.create({
      data: {
        name: "Test tenant",
        slug: `testplans${next()}`,
        ownerName: "Test Owner",
        ownerEmail: "owner@example.com",
        createdById: staff.owner.id,
      },
    });
    return tenant.id;
  }

  const errorOf = (reply: Reply) =>
    reply.body.error as {
      code: string;
      message: string;
      details?: { problems: { path: string; message: string }[] };
    };

  describe("who may use them", () => {
    const everyone = { owner: 200, operator: 200, support: 200, billing: 200 };
    const ownerAndBilling = { owner: 200, operator: 403, support: 403, billing: 200 };

    it.each<[string, string, Record<PlatformRole, number>, unknown?]>([
      ["GET", "/plans", everyone],
      ["GET", "/plans/:id", everyone],
      ["POST", "/plans", { ...ownerAndBilling, owner: 201, billing: 201 }],
      ["PATCH", "/plans/:id", ownerAndBilling, { name: "New name" }],
      ["POST", "/plans/:id/retire", ownerAndBilling],
    ])("%s %s", async (method, route, expected, body) => {
      const isCreate = method === "POST" && route === "/plans";
      for (const role of ROLES) {
        const path = route.replace(":id", (await createPlan()).id);
        const reply = await send(role, method, path, isCreate ? newPlan() : body);
        expect({ role, status: reply.status }).toEqual({ role, status: expected[role] });
        if (reply.status === 403) expect(errorOf(reply).code).toBe("forbidden");
      }
      const path = route.replace(":id", (await createPlan()).id);
      const anonymous = await send(null, method, path, isCreate ? newPlan() : body);
      expect(anonymous.status).toBe(401);
    });
  });

  describe("create", () => {
    it("saves the plan, fills in the rest and audits it", async () => {
      const requestId = newRequestId();
      const body = newPlan({ name: "  Starter  " });
      const reply = await send("billing", "POST", "/plans", body, requestId);
      expect(reply.status).toBe(201);
      const plan = {
        ...body,
        name: "Starter",
        description: null,
        price: "199.500000",
        currency: "EUR",
        trialDays: null,
        customBranding: false,
        customDomain: false,
        apiAccess: false,
        status: "active",
        createdAt: expect.any(String) as string,
      };
      expect(reply.body).toEqual({ ...plan, id: expect.any(String) as string });

      const id = reply.body.id as string;
      expect((await send("support", "GET", `/plans/${id}`)).body).toEqual(reply.body);
      const [row, ...others] = await auditOf(requestId);
      expect(others).toEqual([]);
      expect(row).toMatchObject({ action: "plan.create", platform_user_id: staff.billing.id });
      expect(row!.details).toMatchObject({ actor: "staff", planId: id, before: null });
      expect(row!.details.after).toEqual({ ...plan, description: undefined });
      expect(row!.details).not.toHaveProperty("textChanged");
    });

    it("refuses a code that is taken, and audits nothing", async () => {
      const requestId = newRequestId();
      const body = newPlan();
      await send("owner", "POST", "/plans", body);
      const reply = await send("owner", "POST", "/plans", body, requestId);
      expect(reply.status).toBe(409);
      expect(errorOf(reply)).toEqual({ code: "conflict", message: PLAN_MESSAGES.codeTaken });
      expect(await auditOf(requestId)).toEqual([]);
    });

    it.each<[string, Record<string, unknown>, string]>([
      ["an unknown field", { color: "red" }, ""],
      ["a status", { status: "retired" }, ""],
      ["a currency", { currency: "USD" }, ""],
      ["the reserved code", { code: "INTERNAL" }, "code"],
      ["a code in small letters", { code: "starter" }, "code"],
      ["a price as a number", { price: 199 }, "price"],
      ["a negative price", { price: "-1" }, "price"],
      ["a price with 7 decimals", { price: "1.0000001" }, "price"],
      ["a missing limit", { maxEsims: undefined }, "maxEsims"],
      ["a negative limit", { maxUsers: -1 }, "maxUsers"],
      ["a limit the database cannot hold", { maxEsims: 2_147_483_648 }, "maxEsims"],
      ["an empty name", { name: "   " }, "name"],
      ["a name with a NUL character", { name: "a\u0000b" }, "name"],
      ["half a surrogate pair", { description: "a\ud800" }, "description"],
    ])("refuses %s", async (_name, changes, path) => {
      const reply = await send("owner", "POST", "/plans", newPlan(changes));
      expect(reply.status).toBe(422);
      expect(errorOf(reply).code).toBe("invalid_input");
      expect(errorOf(reply).details!.problems.map((p) => p.path)).toEqual([path]);
    });
  });

  describe("list", () => {
    it("filters by status and refuses unknown filters", async () => {
      const active = await createPlan();
      const retired = await createPlan();
      await send("owner", "POST", `/plans/${retired.id}/retire`);
      const ids = async (query: string) =>
        ((await send("support", "GET", `/plans${query}`)).body.plans as { id: string }[]).map(
          (plan) => plan.id,
        );
      expect(await ids("")).toEqual(expect.arrayContaining([active.id, retired.id]));
      expect(await ids("?status=active")).toContain(active.id);
      expect(await ids("?status=active")).not.toContain(retired.id);
      expect(await ids("?status=retired")).toContain(retired.id);
      expect((await send("support", "GET", "/plans?state=active")).status).toBe(422);
    });
  });

  describe("update", () => {
    it("changes only the given fields and audits only those", async () => {
      const plan = await createPlan({ description: "Keep me", trialDays: 14, apiAccess: true });
      const requestId = newRequestId();
      const changes = { price: "250", maxEsims: null, name: "Starter" };
      const reply = await send("billing", "PATCH", `/plans/${plan.id}`, changes, requestId);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ ...plan, price: "250.000000", maxEsims: null });
      const [row, ...others] = await auditOf(requestId);
      expect(others).toEqual([]);
      expect(row!.action).toBe("plan.update");
      expect(row!.details).toMatchObject({ planId: plan.id });
      expect(row!.details.before).toEqual({ price: "199.500000", maxEsims: 5000 });
      expect(row!.details.after).toEqual({ price: "250.000000", maxEsims: null });
    });

    it("audits only that the description was set or changed, never the text", async () => {
      const text = { description: "old-made-up-text" };
      const requestIds = [newRequestId(), newRequestId(), newRequestId()] as const;
      const created = await send("owner", "POST", "/plans", newPlan(text), requestIds[0]);
      const path = `/plans/${created.body.id as string}`;
      const body = { description: "new-made-up-text", maxEsims: 1 };
      expect((await send("owner", "PATCH", path, body, requestIds[1])).body).toMatchObject(body);
      await send("owner", "PATCH", path, { description: null }, requestIds[2]);

      const rows = [];
      for (const id of requestIds) rows.push(...(await auditOf(id)));
      expect(rows.map((row) => [row.action, row.details.textChanged])).toEqual([
        ["plan.create", ["description"]],
        ["plan.update", ["description"]],
        ["plan.update", ["description"]],
      ]);
      expect(rows[1]!.details).toMatchObject({
        before: { maxEsims: 5000 },
        after: { maxEsims: 1 },
      });
      expect(rows[2]!.details).toMatchObject({ before: {}, after: {} });
      expect(JSON.stringify(rows)).not.toContain("made-up-text");
      expect(JSON.stringify(rows)).not.toContain('"description":');
    });

    it("saves and audits nothing when nothing is different", async () => {
      const plan = await createPlan();
      for (const body of [{}, { price: "199.50", maxUsers: null }]) {
        const requestId = newRequestId();
        const reply = await send("owner", "PATCH", `/plans/${plan.id}`, body, requestId);
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual(plan);
        expect(await auditOf(requestId)).toEqual([]);
      }
    });

    it("never changes the limits of an existing tenant", async () => {
      const plan = await createPlan();
      const tenantId = await createTenant();
      await prisma.$transaction((tx) =>
        copyPlanLimits(tx, { planId: plan.id, tenantId, now: new Date() }),
      );
      const before = await prisma.tenantLimit.findUnique({ where: { tenantId } });
      const reply = await send("owner", "PATCH", `/plans/${plan.id}`, { maxEsims: 1 });
      expect(reply.status).toBe(200);
      expect(await prisma.tenantLimit.findUnique({ where: { tenantId } })).toEqual(before);
    });

    it("refuses the code, the status, unknown fields and a missing body", async () => {
      const { id } = await createPlan();
      for (const body of [{ code: "OTHER" }, { status: "retired" }, { x: 1 }, undefined]) {
        const reply = await send("owner", "PATCH", `/plans/${id}`, body);
        expect(reply.status).toBe(422);
        expect(errorOf(reply).code).toBe("invalid_input");
      }
    });

    it("undoes the change when the audit row cannot be written", async () => {
      const plan = await createPlan();
      const writer = t.app.get(AuditWriter);
      const append = writer.append.bind(writer);
      writer.append = () => Promise.reject(new Error("made-up audit failure"));
      try {
        const reply = await send("owner", "PATCH", `/plans/${plan.id}`, { name: "Other" });
        expect(reply.status).toBe(500);
      } finally {
        writer.append = append;
      }
      expect((await send("owner", "GET", `/plans/${plan.id}`)).body).toEqual(plan);
    });
  });

  describe("retire", () => {
    it("retires once, keeps the row, and then refuses changes", async () => {
      const plan = await createPlan();
      const requestId = newRequestId();
      const reply = await send("owner", "POST", `/plans/${plan.id}/retire`, undefined, requestId);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ ...plan, status: "retired" });
      const [row] = await auditOf(requestId);
      expect(row).toMatchObject({
        action: "plan.retire",
        details: { planId: plan.id, before: { status: "active" }, after: { status: "retired" } },
      });

      const again = await send("owner", "POST", `/plans/${plan.id}/retire`);
      expect(again.status).toBe(409);
      expect(errorOf(again).message).toBe(PLAN_MESSAGES.alreadyRetired);
      const change = await send("owner", "PATCH", `/plans/${plan.id}`, { name: "Other" });
      expect(change.status).toBe(409);
      expect(errorOf(change).message).toBe(PLAN_MESSAGES.retired);
      expect((await send("owner", "GET", `/plans/${plan.id}`)).body.status).toBe("retired");
    });

    it("lets only one of two requests at once succeed", async () => {
      const { id } = await createPlan();
      const replies = await Promise.all(
        [1, 2].map(() => send("owner", "POST", `/plans/${id}/retire`)),
      );
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    });
  });

  it("answers 404 for an unknown id and for text that is not an id", async () => {
    for (const id of [randomUUID(), "starter"]) {
      for (const reply of [
        await send("owner", "GET", `/plans/${id}`),
        await send("owner", "PATCH", `/plans/${id}`, { name: "Other" }),
        await send("owner", "POST", `/plans/${id}/retire`),
      ]) {
        expect(reply.status).toBe(404);
        expect(errorOf(reply).code).toBe("not_found");
      }
    }
  });

  describe("copyPlanLimits", () => {
    const now = new Date("2027-01-04T09:00:00.123Z");
    const copy = (planId: string, tenantId: string, allowInternalPlan?: boolean) =>
      prisma.$transaction((tx) => copyPlanLimits(tx, { planId, tenantId, now, allowInternalPlan }));
    const limitsOf = (tenantId: string) => prisma.tenantLimit.findUnique({ where: { tenantId } });

    it("copies every limit, as the system", async () => {
      const plan = await createPlan({ customDomain: true });
      const tenantId = await createTenant();
      await copy(plan.id, tenantId);
      expect(await limitsOf(tenantId)).toMatchObject({
        maxSubResellers: 10,
        maxEsims: 5000,
        maxUsers: null,
        maxPackageTemplates: 0,
        maxStorageGb: 50,
        customBranding: false,
        customDomain: true,
        apiAccess: false,
        isCustom: false,
        updatedById: null,
        updatedAt: now,
      });
    });

    it("refuses a retired or unknown plan and adds nothing", async () => {
      const { id } = await createPlan();
      await send("owner", "POST", `/plans/${id}/retire`);
      const tenantId = await createTenant();
      await expect(copy(id, tenantId)).rejects.toThrow(PlanRetiredError);
      await expect(copy(id, tenantId, true)).rejects.toThrow(PlanRetiredError);
      await expect(copy(randomUUID(), tenantId)).rejects.toThrow(PlanNotFoundError);
      expect(await limitsOf(tenantId)).toBeNull();
    });

    it("accepts the retired INTERNAL plan only when asked to", async () => {
      const { id } = await prisma.subscriptionPlan.create({
        data: {
          code: "INTERNAL",
          name: "Internal",
          price: "0",
          billingInterval: "monthly",
          isolationTier: "dedicated_server",
          status: "retired",
        },
      });
      const tenantId = await createTenant();
      await expect(copy(id, tenantId)).rejects.toThrow(PlanRetiredError);
      await copy(id, tenantId, true);
      expect(await limitsOf(tenantId)).toMatchObject({ maxEsims: null, isCustom: false });
    });

    it("is undone with the caller's transaction", async () => {
      const { id } = await createPlan();
      const tenantId = await createTenant();
      const failing = prisma.$transaction(async (tx) => {
        await copyPlanLimits(tx, { planId: id, tenantId, now });
        throw new Error("made-up failure");
      });
      await expect(failing).rejects.toThrow("made-up failure");
      expect(await limitsOf(tenantId)).toBeNull();
    });

    it("keeps the plan from being retired until the caller's transaction ends", async () => {
      const { id } = await createPlan();
      const tenantId = await createTenant();
      let retiring: Promise<Reply> | undefined;
      let retired = false;
      await prisma.$transaction(async (tx) => {
        await copyPlanLimits(tx, { planId: id, tenantId, now });
        retiring = send("owner", "POST", `/plans/${id}/retire`).then((reply) => {
          retired = true;
          return reply;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(retired).toBe(false);
      });
      expect((await retiring!).status).toBe(200);
    });
  });
});
