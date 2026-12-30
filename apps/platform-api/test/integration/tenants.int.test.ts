import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import type { Prisma } from "../../src/generated/prisma/client.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { TENANT_MESSAGES } from "../../src/modules/tenants/tenants.service.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
let counter = 0;
const next = () => (counter += 1);
const newRequestId = () => `tenants-${next()}`;

describe("tenants", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;

  beforeAll(async () => {
    t = await startAuthApp();
    prisma = t.app.get(PrismaService);
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.21.${next()}`);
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

  const createTenant = (changes: Partial<Prisma.TenantUncheckedCreateInput> = {}) =>
    prisma.tenant.create({
      data: {
        name: "Test tenant",
        slug: `testtenant${next()}`,
        status: "active",
        ownerName: "Test Owner",
        ownerEmail: "owner@example.com",
        createdById: staff.owner.id,
        ...changes,
      },
    });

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

  const errorOf = (reply: Reply) =>
    reply.body.error as {
      code: string;
      message: string;
      details?: { problems: { path: string; message: string }[] };
    };

  const slugsOf = (reply: Reply) => (reply.body.tenants as { slug: string }[]).map((x) => x.slug);

  describe("who may use them", () => {
    const everyone = { owner: 200, operator: 200, support: 200, billing: 200 };
    it.each<[string, string, Record<PlatformRole, number>, unknown?]>([
      ["GET", "/tenants", everyone],
      ["GET", "/tenants/:id", everyone],
      [
        "PATCH",
        "/tenants/:id",
        { owner: 200, operator: 200, support: 403, billing: 403 },
        { name: "New name" },
      ],
    ])("%s %s", async (method, route, expected, body) => {
      const path = route.replace(":id", (await createTenant()).id);
      for (const role of ROLES) {
        const reply = await send(role, method, path, body);
        expect({ role, status: reply.status }).toEqual({ role, status: expected[role] });
        if (reply.status === 403) expect(errorOf(reply).code).toBe("forbidden");
      }
      expect((await send(null, method, path, body)).status).toBe(401);
    });
  });

  describe("what is shown", () => {
    it("shows a new tenant with nothing else yet", async () => {
      const tenant = await createTenant({ status: "provisioning" });
      const reply = await send("support", "GET", `/tenants/${tenant.id}`);
      expect(reply.body).toEqual({
        id: tenant.id,
        name: "Test tenant",
        slug: tenant.slug,
        status: "provisioning",
        ownerName: "Test Owner",
        ownerEmail: "owner@example.com",
        billingEmail: null,
        country: null,
        notes: null,
        createdAt: tenant.createdAt.toISOString(),
        updatedAt: tenant.updatedAt.toISOString(),
        deletedAt: null,
        plan: null,
        limits: null,
        syncStatus: null,
        deployment: null,
        usage: null,
      });
    });

    it("shows plan, limits, deployment and newest usage, but no secret, server or Yesim data", async () => {
      const tenant = await createTenant();
      const tenantId = tenant.id;
      const plan = await prisma.subscriptionPlan.create({
        data: {
          code: `T_PLAN_${next()}`,
          name: "Pro",
          price: "10",
          billingInterval: "monthly",
          isolationTier: "dedicated_server",
        },
      });
      const oldPlan = await prisma.subscriptionPlan.create({
        data: {
          code: `T_PLAN_${next()}`,
          name: "Old",
          price: "10",
          billingInterval: "monthly",
          isolationTier: "dedicated_server",
        },
      });
      const subscription = { tenantId, createdById: staff.owner.id, startsAt: new Date() };
      await prisma.tenantSubscription.create({
        data: { ...subscription, planId: oldPlan.id, status: "ended" },
      });
      await prisma.tenantSubscription.create({
        data: { ...subscription, planId: plan.id, status: "past_due" },
      });
      await prisma.tenantLimit.create({ data: { tenantId, maxEsims: 5, isCustom: true } });
      const provisionedAt = new Date("2027-01-04T09:00:00Z");
      await prisma.tenantDeployment.create({
        data: {
          tenantId,
          status: "ready",
          provisionedAt,
          serverHost: "hidden-server",
          dbHost: "hidden-dbhost",
          dbName: `hidden_db_${next()}`,
          dbSecretRef: "hidden-db-ref",
          serviceKeySecretRef: "hidden-service-ref",
          appDomain: `hidden-${next()}.example.com`,
        },
      });
      await prisma.yesimConnection.create({
        data: {
          tenantId,
          apiBaseUrl: "https://hidden-yesim.example.com",
          tokenSecretRef: "hidden-yesim-ref",
          cdrSecretRef: "hidden-cdr-ref",
          sftpUsername: "hidden-sftp-user",
        },
      });
      const counts = { subResellerCount: 1, agentCount: 2, userCount: 4 };
      for (const [takenAt, esimCount] of [
        ["2027-01-02T00:00:00.000Z", 30],
        ["2027-01-01T00:00:00.000Z", 20],
      ] as const) {
        await prisma.tenantUsageSnapshot.create({
          data: { tenantId, takenAt, esimCount, storageGb: "12.5", ...counts },
        });
      }

      const one = await send("support", "GET", `/tenants/${tenantId}`);
      expect(one.body).toMatchObject({
        plan: { id: plan.id, code: plan.code, name: "Pro", subscriptionStatus: "past_due" },
        limits: { maxEsims: 5, maxUsers: null, isCustom: true },
        usage: {
          ...counts,
          takenAt: "2027-01-02T00:00:00.000Z",
          esimCount: 30,
          storageGb: "12.500",
        },
      });
      expect(one.body.deployment).toEqual({
        status: "ready",
        provisionedAt: provisionedAt.toISOString(),
      });
      const list = await send("support", "GET", `/tenants?search=${tenant.slug}`);
      expect(list.body.tenants).toEqual([one.body]);
      const change = await send("owner", "PATCH", `/tenants/${tenantId}`, { notes: "x" });
      for (const reply of [one, list, change]) {
        expect(reply.status).toBe(200);
        expect(reply.text).not.toMatch(/hidden|secret|yesim|sftp/i);
      }
    });
  });

  describe("list", () => {
    it("pages newest first", async () => {
      const mark = `paging${next()}`;
      const slugs: string[] = [];
      for (let i = 0; i < 5; i += 1) slugs.unshift((await createTenant({ name: mark })).slug);
      const pages: string[][] = [];
      let cursor = "";
      do {
        const reply = await send("owner", "GET", `/tenants?search=${mark}&limit=2${cursor}`);
        pages.push(slugsOf(reply));
        const nextCursor = reply.body.nextCursor as string | null;
        cursor = nextCursor ? `&cursor=${nextCursor}` : "";
      } while (cursor);
      expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
      expect(pages.flat()).toEqual(slugs);
    });

    it("searches name and slug in any letter case, and takes % and _ literally", async () => {
      const percent = await createTenant({ name: "Fifty 50% Off" });
      const other = await createTenant({ name: "Fifty 500 Off" });
      expect(slugsOf(await send("owner", "GET", "/tenants?search=fifty%2050%25"))).toEqual([
        percent.slug,
      ]);
      expect(slugsOf(await send("owner", "GET", "/tenants?search=FIFTY_50"))).toEqual([]);
      const bySlug = await send("owner", "GET", `/tenants?search=${other.slug.toUpperCase()}`);
      expect(slugsOf(bySlug)).toContain(other.slug);
    });

    it("filters by status and hides deleted tenants unless asked", async () => {
      const mark = `status${next()}`;
      const make = (changes: Partial<Prisma.TenantUncheckedCreateInput>) =>
        createTenant({ name: mark, ...changes });
      const active = await make({ status: "active" });
      const cancelled = await make({ status: "cancelled" });
      const deleted = await make({ status: "deleted", deletedAt: new Date() });
      const list = async (query: string) =>
        slugsOf(await send("owner", "GET", `/tenants?search=${mark}${query}`));
      expect(await list("")).toEqual([cancelled.slug, active.slug]);
      expect(await list("&status=active")).toEqual([active.slug]);
      expect(await list("&status=deleted")).toEqual([deleted.slug]);
      expect((await send("owner", "GET", `/tenants/${deleted.id}`)).status).toBe(200);
    });

    it.each(["limit=0", "limit=101", "status=gone", "cursor=x", "slug=x"])(
      "refuses ?%s",
      async (query) => {
        const reply = await send("owner", "GET", `/tenants?${query}`);
        expect(reply.status).toBe(422);
        expect(errorOf(reply).code).toBe("invalid_input");
      },
    );
  });

  describe("update", () => {
    it("changes only the given details and audits only those", async () => {
      const tenant = await createTenant({ country: "LK", notes: "Keep me" });
      const requestId = newRequestId();
      const reply = await send(
        "operator",
        "PATCH",
        `/tenants/${tenant.id}`,
        {
          name: "Renamed",
          country: null,
          billingEmail: "bills@example.com",
          ownerName: "Test Owner",
        },
        requestId,
      );
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        name: "Renamed",
        country: null,
        billingEmail: "bills@example.com",
        notes: "Keep me",
        slug: tenant.slug,
      });
      expect((await send("owner", "GET", `/tenants/${tenant.id}`)).body).toEqual(reply.body);

      const [row, ...others] = await auditOf(requestId);
      expect(others).toEqual([]);
      expect(row).toMatchObject({
        action: "tenant.update",
        platform_user_id: staff.operator.id,
        tenant_id: tenant.id,
      });
      expect(row!.details.before).toEqual({
        name: "Test tenant",
        country: "LK",
        billingEmail: null,
      });
      expect(row!.details.after).toEqual({
        name: "Renamed",
        country: null,
        billingEmail: "bills@example.com",
      });
    });

    it("audits only that the notes changed, never the old or new text", async () => {
      const tenant = await createTenant({ notes: "old-made-up-note" });
      const path = `/tenants/${tenant.id}`;
      const cases = [
        { body: { notes: "new-made-up-note" }, before: {}, after: {} },
        { body: { notes: null }, before: {}, after: {} },
        {
          body: { notes: "third-made-up-note", ownerEmail: "new@example.com" },
          before: { ownerEmail: "owner@example.com" },
          after: { ownerEmail: "new@example.com" },
        },
      ];
      for (const { body, before, after } of cases) {
        const requestId = newRequestId();
        const reply = await send("owner", "PATCH", path, body, requestId);
        expect(reply.body.notes).toBe(body.notes);
        const [row] = await auditOf(requestId);
        expect(row!.details).toMatchObject({ textChanged: ["notes"] });
        expect(row!.details.before).toEqual(before);
        expect(row!.details.after).toEqual(after);
        expect(JSON.stringify(row)).not.toContain("made-up-note");
      }
    });

    it("saves and audits nothing when nothing is different", async () => {
      const tenant = await createTenant();
      for (const body of [{}, { name: "Test tenant", notes: null }]) {
        const requestId = newRequestId();
        const reply = await send("owner", "PATCH", `/tenants/${tenant.id}`, body, requestId);
        expect(reply.status).toBe(200);
        expect(reply.body.updatedAt).toBe(tenant.updatedAt.toISOString());
        expect(await auditOf(requestId)).toEqual([]);
      }
    });

    it.each<[string, Record<string, unknown>, string]>([
      ["the slug", { slug: "other" }, ""],
      ["the status", { status: "active" }, ""],
      ["an unknown field", { color: "red" }, ""],
      ["an empty name", { name: " " }, "name"],
      ["no owner email", { ownerEmail: null }, "ownerEmail"],
      ["a wrong email", { billingEmail: "bills" }, "billingEmail"],
      ["a country in small letters", { country: "lk" }, "country"],
      ["a NUL character", { notes: "a\u0000b" }, "notes"],
    ])("refuses %s", async (_name, body, path) => {
      const tenant = await createTenant();
      const reply = await send("owner", "PATCH", `/tenants/${tenant.id}`, body);
      expect(reply.status).toBe(422);
      expect(errorOf(reply).details!.problems.map((p) => p.path)).toEqual([path]);
    });

    it("refuses a cancelled or deleted tenant and audits nothing", async () => {
      for (const changes of [
        { status: "cancelled" },
        { status: "deleted", deletedAt: new Date() },
      ] as const) {
        const tenant = await createTenant(changes);
        const requestId = newRequestId();
        const body = { name: "Other" };
        const reply = await send("owner", "PATCH", `/tenants/${tenant.id}`, body, requestId);
        expect(reply.status).toBe(409);
        expect(errorOf(reply)).toEqual({ code: "conflict", message: TENANT_MESSAGES.closed });
        expect(await auditOf(requestId)).toEqual([]);
      }
    });

    it("undoes the change when the audit row cannot be written", async () => {
      const tenant = await createTenant();
      const writer = t.app.get(AuditWriter);
      const append = writer.append.bind(writer);
      writer.append = () => Promise.reject(new Error("made-up audit failure"));
      try {
        const reply = await send("owner", "PATCH", `/tenants/${tenant.id}`, { name: "Other" });
        expect(reply.status).toBe(500);
      } finally {
        writer.append = append;
      }
      const after = await send("owner", "GET", `/tenants/${tenant.id}`);
      expect(after.body.name).toBe("Test tenant");
    });

    it("keeps both of two changes at once, each with the right before values", async () => {
      const tenant = await createTenant({ name: "0" });
      const ids = [newRequestId(), newRequestId()];
      await Promise.all(
        ids.map((id, i) =>
          send("owner", "PATCH", `/tenants/${tenant.id}`, { name: `${i + 1}` }, id),
        ),
      );
      const rows = [...(await auditOf(ids[0]!)), ...(await auditOf(ids[1]!))];
      const steps = rows.map(({ details }) => [
        (details.before as { name: string }).name,
        (details.after as { name: string }).name,
      ]);
      const first = steps.find(([before]) => before === "0")!;
      const second = steps.find((step) => step !== first)!;
      expect(second[0]).toBe(first[1]);
    });
  });

  it("answers 404 for an unknown id and for text that is not an id", async () => {
    for (const id of [randomUUID(), "acme"]) {
      for (const reply of [
        await send("owner", "GET", `/tenants/${id}`),
        await send("owner", "PATCH", `/tenants/${id}`, { name: "Other" }),
      ]) {
        expect(reply.status).toBe(404);
        expect(errorOf(reply).code).toBe("not_found");
      }
    }
  });
});
