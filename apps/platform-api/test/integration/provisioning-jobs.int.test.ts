import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import type { ProvisioningJobStatus } from "../../src/generated/prisma/client.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { JOB_QUEUE_DOWN } from "../../src/modules/provisioning/provisioning.controller.js";
import { jobResponseSchema } from "../../src/modules/provisioning/provisioning.schemas.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

// The real API with made-up workflow steps. No worker runs, so each job stays as a test put it.

type Jar = Record<string, string>;
type Action = "resume" | "cancel";
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
let counter = 0;
const next = () => (counter += 1);
const newRequestId = () => `jobs-${next()}`;

describe("provisioning jobs", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  let queue: QueueConnection;
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;
  /** Signed in, without a 2FA code confirmed for this session. */
  let ownerWithoutMfa: Jar;

  beforeAll(async () => {
    t = await startAuthApp({ workflowSteps: { create: ["first", "second"] } });
    prisma = t.app.get(PrismaService);
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.80.${next()}`);
    }
    const second = await t.createStaff({ role: "owner" });
    ownerWithoutMfa = await t.signIn(second, `198.18.80.${next()}`);
    await confirmMfa();
  });

  afterAll(async () => {
    await queue?.onModuleDestroy();
    await t?.close();
  });

  async function confirmMfa() {
    t.clock.advance({ seconds: 30 });
    for (const role of ROLES) {
      const reply = await t.post(
        "/auth/mfa",
        { code: staff[role].code() },
        { cookies: jars[role] },
      );
      if (reply.status !== 204) throw new Error(`/auth/mfa answered ${reply.status}`);
    }
  }

  const send = (
    as: PlatformRole | Jar | null,
    method: string,
    path: string,
    requestId?: string,
  ): Promise<Reply> =>
    t.request(method, path, {
      cookies: typeof as === "string" ? jars[as] : (as ?? undefined),
      requestId,
    });
  const change = (
    id: string,
    action: Action,
    as: PlatformRole | Jar | null = "owner",
    req?: string,
  ) => send(as, "POST", `/provisioning-jobs/${id}/${action}`, req);
  const errorOf = (reply: Reply) => reply.body.error as { code: string; message: string };

  const newTenant = async (deletedAt: Date | null = null) => {
    const { id } = await prisma.tenant.create({
      data: {
        name: "Test tenant",
        slug: `jobtenant${next()}`,
        ownerName: "Test Owner",
        ownerEmail: "owner@example.com",
        createdById: staff.owner.id,
        deletedAt,
      },
    });
    return id;
  };

  /** A job that stopped in its second step, as the worker leaves it. */
  async function newJob(status: ProvisioningJobStatus, tenantId?: string): Promise<string> {
    const { id } = await prisma.provisioningJob.create({
      data: {
        tenantId: tenantId ?? (await newTenant()),
        type: "create",
        status,
        currentStep: status === "failed" || status === "waiting_manual" ? "second" : null,
        requestedById: staff.operator.id,
        log: "purple walrus",
        steps: {
          create: [
            { stepKey: "first", position: 1, status: "done", attempts: 1, output: { made: "it" } },
            {
              stepKey: "second",
              position: 2,
              status: status === "failed" || status === "waiting_manual" ? status : "pending",
              attempts: 3,
              error: "The server did not answer",
            },
          ],
        },
      },
    });
    return id;
  }

  const stateOf = async (id: string) => {
    const job = await prisma.provisioningJob.findUniqueOrThrow({
      where: { id },
      include: { steps: { orderBy: { position: "asc" } } },
    });
    return { job, messages: await messagesOf(id), events: await eventsOf(id) };
  };
  const messagesOf = async (jobId: string) => {
    const { rows } = await t.client.query<{ data: unknown }>(
      "SELECT data FROM pgboss.job WHERE data->>'jobId' = $1",
      [jobId],
    );
    return rows.map(({ data }) => data);
  };
  const eventsOf = (jobId: string) =>
    prisma.platformAuditEvent.findMany({
      where: { details: { path: ["jobId"], equals: jobId } },
      orderBy: { createdAt: "asc" },
    });

  // In order: until here no worker has created the queue.
  it("resume and cancel answer 503 and change nothing while the queue is down", async () => {
    const id = await newJob("failed");
    for (const action of ["resume", "cancel"] as const) {
      const reply = await change(id, action);
      expect(reply.status).toBe(503);
      expect(errorOf(reply)).toEqual({ code: "unavailable", message: JOB_QUEUE_DOWN });
    }
    expect((await send("owner", "GET", `/provisioning-jobs/${id}`)).body).toMatchObject({
      status: "failed",
      cancelRequestedAt: null,
    });
    queue = new QueueConnection(t.db.url, "worker");
    await queue.ready();
  });

  describe("who may use them", () => {
    const VIEW = { owner: 200, operator: 200, support: 200, billing: 403 };
    it.each<[string, string, Record<PlatformRole, number>]>([
      ["GET", "/provisioning-jobs/:job", VIEW],
      ["GET", "/tenants/:tenant/provisioning-jobs", VIEW],
      [
        "POST",
        "/provisioning-jobs/:job/resume",
        { owner: 202, operator: 202, support: 403, billing: 403 },
      ],
      [
        "POST",
        "/provisioning-jobs/:job/cancel",
        { owner: 202, operator: 403, support: 403, billing: 403 },
      ],
    ])("%s %s", async (method, route, expected) => {
      for (const role of [...ROLES, null]) {
        const tenant = await newTenant();
        const job = await newJob("failed", tenant);
        const requestId = newRequestId();
        const path = route.replace(":job", job).replace(":tenant", tenant);
        const reply = await send(role, method, path, requestId);
        const status = role ? expected[role] : 401;
        expect({ role, status: reply.status }).toEqual({ role, status });
        if (status < 400) continue;
        const { job: after, messages } = await stateOf(job);
        expect([after.status, after.cancelRequestedAt, messages]).toEqual(["failed", null, []]);
        if (status !== 403) continue;
        expect(errorOf(reply).code).toBe("forbidden");
        expect(await prisma.platformAuditEvent.findMany({ where: { requestId } })).toMatchObject([
          { action: "permission.denied", platformUserId: staff[role!].id },
        ]);
      }
    });

    it("resume and cancel need a 2FA code from the last 5 minutes", async () => {
      const id = await newJob("failed");
      const expectRefused = async (as: PlatformRole | Jar) => {
        for (const action of ["resume", "cancel"] as const) {
          const reply = await change(id, action, as);
          expect([reply.status, errorOf(reply).code]).toEqual([403, "mfa_required"]);
        }
        const { job, messages, events } = await stateOf(id);
        expect([job.status, job.cancelRequestedAt, messages, events]).toEqual([
          "failed",
          null,
          [],
          [],
        ]);
      };
      await expectRefused(ownerWithoutMfa);
      t.clock.advance({ seconds: 5 * 60 + 1 });
      await expectRefused("owner");
      expect((await send("owner", "GET", `/provisioning-jobs/${id}`)).status).toBe(200);
      await confirmMfa();
      expect((await change(id, "resume")).status).toBe(202);
    });
  });

  describe("an id that is unknown or badly formed", () => {
    it.each([
      ["GET", "/provisioning-jobs/:id", "There is no provisioning job with this id"],
      ["POST", "/provisioning-jobs/:id/resume", "There is no provisioning job with this id"],
      ["POST", "/provisioning-jobs/:id/cancel", "There is no provisioning job with this id"],
      ["GET", "/tenants/:id/provisioning-jobs", "There is no tenant with this id"],
    ])("%s %s: 404", async (method, route, message) => {
      for (const id of [randomUUID(), "purple-walrus", "1", "%00"]) {
        const reply = await send("owner", method, route.replace(":id", id));
        expect(reply.status).toBe(404);
        expect(reply.body).toEqual({ error: { code: "not_found", message } });
      }
    });
  });

  describe("what is shown", () => {
    it("everything the admin screen needs, and nothing else", async () => {
      const tenantId = await newTenant();
      const id = await newJob("failed", tenantId);
      const at = new Date("2026-12-01T10:00:00.000Z");
      await prisma.provisioningJob.update({
        where: { id },
        data: { startedAt: at, finishedAt: at, cancelRequestedAt: at },
      });
      const { createdAt } = await prisma.provisioningJob.findUniqueOrThrow({ where: { id } });
      const reply = await send("support", "GET", `/provisioning-jobs/${id}`);
      expect(reply.status).toBe(200);
      const time = at.toISOString();
      const expected = {
        id,
        tenantId,
        type: "create",
        status: "failed",
        currentStep: "second",
        createdAt: createdAt.toISOString(),
        startedAt: time,
        finishedAt: time,
        cancelRequestedAt: time,
        steps: [
          {
            stepKey: "first",
            position: 1,
            status: "done",
            attempts: 1,
            startedAt: null,
            finishedAt: null,
            error: null,
            output: { made: "it" },
          },
          {
            stepKey: "second",
            position: 2,
            status: "failed",
            attempts: 3,
            startedAt: null,
            finishedAt: null,
            error: "The server did not answer",
            output: null,
          },
        ],
      };
      // Exactly these fields: not the job's log, nor who asked for it.
      expect(reply.body).toEqual(expected);
      expect(jobResponseSchema.strict().safeParse(reply.body).success).toBe(true);
      const list = await send("support", "GET", `/tenants/${tenantId}/provisioning-jobs`);
      expect(list.body).toEqual({ jobs: [expected] });
    });

    it("a tenant without jobs: an empty list, also when it was deleted", async () => {
      for (const id of [await newTenant(), await newTenant(new Date())]) {
        const reply = await send("owner", "GET", `/tenants/${id}/provisioning-jobs`);
        expect([reply.status, reply.body]).toEqual([200, { jobs: [] }]);
      }
    });

    it("only this tenant's jobs, newest first, up to the limit", async () => {
      const tenantId = await newTenant();
      const ids: string[] = [];
      for (let i = 0; i < 22; i += 1) ids.unshift(await newJob("succeeded", tenantId));
      await newJob("succeeded");
      const list = async (query: string) => {
        const reply = await send("owner", "GET", `/tenants/${tenantId}/provisioning-jobs${query}`);
        expect(reply.status).toBe(200);
        return (reply.body.jobs as { id: string }[]).map((job) => job.id);
      };
      expect(await list("")).toEqual(ids.slice(0, 20));
      expect(await list("?limit=2")).toEqual(ids.slice(0, 2));
      expect(await list("?limit=50")).toEqual(ids);
      for (const query of ["?limit=0", "?limit=51", "?limit=two", "?page=2"]) {
        const reply = await send("owner", "GET", `/tenants/${tenantId}/provisioning-jobs${query}`);
        expect([reply.status, errorOf(reply).code]).toEqual([422, "invalid_input"]);
      }
    });
  });

  describe("resume and cancel", () => {
    it.each(["failed", "waiting_manual"] as const)("resume: a job that is %s", async (status) => {
      const id = await newJob(status);
      const requestId = newRequestId();
      const reply = await change(id, "resume", "operator", requestId);
      expect(reply.status).toBe(202);
      expect(reply.body).toMatchObject({
        id,
        status: "queued",
        cancelRequestedAt: null,
        steps: [{ status: "done" }, { status: "pending", attempts: 0, error: null }],
      });
      const { messages, events } = await stateOf(id);
      expect(messages).toEqual([{ jobId: id }]);
      expect(events).toMatchObject([
        {
          action: "provisioning.resume",
          platformUserId: staff.operator.id,
          tenantId: reply.body.tenantId,
          requestId,
          details: { status, step: "second" },
        },
      ]);
    });

    it.each(["queued", "running", "failed", "waiting_manual"] as const)(
      "cancel: a job that is %s, and asking again changes nothing",
      async (status) => {
        const id = await newJob(status);
        const requestId = newRequestId();
        const reply = await change(id, "cancel", "owner", requestId);
        expect(reply.status).toBe(202);
        expect(reply.body).toMatchObject({
          id,
          status: status === "running" ? "running" : "queued",
          cancelRequestedAt: expect.any(String),
        });
        const after = await stateOf(id);
        expect(after.messages).toEqual([{ jobId: id }]);
        expect(after.events).toMatchObject([
          { action: "provisioning.cancel", platformUserId: staff.owner.id, requestId },
        ]);

        expect((await change(id, "cancel")).status).toBe(202);
        expect(await stateOf(id)).toEqual(after);
      },
    );

    const expectConflict = async (id: string, action: Action, message: string) => {
      const before = await stateOf(id);
      const reply = await change(id, action);
      expect(reply.status).toBe(409);
      expect(reply.body).toEqual({ error: { code: "conflict", message } });
      expect(await stateOf(id)).toEqual(before);
    };

    it.each([
      ["succeeded", "This job has succeeded, so it can no longer be resumed or cancelled"],
      ["cancelled", "This job was cancelled, so it can no longer be resumed or cancelled"],
    ] as const)("neither, once the job is %s", async (status, message) => {
      const id = await newJob(status);
      await expectConflict(id, "resume", message);
      await expectConflict(id, "cancel", message);
    });

    it.each(["queued", "running"] as const)("no resume of a job that is %s", async (status) => {
      await expectConflict(
        await newJob(status),
        "resume",
        "Only a job that failed or waits for a person can be resumed. This one is not finished: wait for it, or cancel it",
      );
    });

    it("a job that is being cancelled: wait; if its clean-up failed: resume", async () => {
      const id = await newJob("running");
      await change(id, "cancel");
      await expectConflict(
        id,
        "resume",
        "This job is being cancelled. Wait until that has finished",
      );
      await prisma.provisioningJob.update({
        where: { id },
        data: { status: "failed", currentStep: "clean_up" },
      });
      await prisma.provisioningJobStep.create({
        data: { provisioningJobId: id, stepKey: "clean_up", position: 3, status: "failed" },
      });
      await expectConflict(
        id,
        "cancel",
        "The clean-up of this job failed. Resume the job to try it again",
      );
      expect((await change(id, "resume")).status).toBe(202);
    });

    it("neither, while the tenant has another job that is not finished", async () => {
      const tenantId = await newTenant();
      const id = await newJob("failed", tenantId);
      await newJob("running", tenantId);
      const message =
        "The tenant has another provisioning job that is not finished. Finish or cancel that one first";
      await expectConflict(id, "resume", message);
      await expectConflict(id, "cancel", message);
    });

    it("two resumes at once: one counts, the other gets 409", async () => {
      for (let round = 0; round < 5; round += 1) {
        const id = await newJob("failed");
        const replies = await Promise.all([
          change(id, "resume", "owner"),
          change(id, "resume", "operator"),
        ]);
        expect(replies.map((reply) => reply.status).sort()).toEqual([202, 409]);
        const { job, messages, events } = await stateOf(id);
        expect(job.status).toBe("queued");
        expect(messages).toHaveLength(1);
        expect(events.map((event) => event.action)).toEqual(["provisioning.resume"]);
      }
    });

    // Both orders, each forced: the second waits for the first one's lock on the job.
    it.each([
      ["resume", "cancel", [202, 202], ["provisioning.resume", "provisioning.cancel"]],
      ["cancel", "resume", [202, 409], ["provisioning.cancel"]],
    ] as const)(
      "%s and, at the same time, %s: the job is cancelled",
      async (first, second, statuses, actions) => {
        const id = await newJob("failed");
        const blocker = await blockJob(id);
        try {
          const one = change(id, first);
          await waitingFor(1);
          const two = change(id, second);
          await waitingFor(2);
          await blocker.release();
          const replies = await Promise.all([one, two]);
          expect(replies.map((reply) => reply.status)).toEqual(statuses);
        } finally {
          await blocker.release();
        }
        const { job, messages, events } = await stateOf(id);
        expect(job).toMatchObject({ status: "queued", cancelRequestedAt: expect.any(Date) });
        expect(messages).toHaveLength(actions.length);
        expect(events.map((event) => event.action)).toEqual(actions);
      },
    );
  });

  /** Holds the lock on a job, so requests for it queue up in the order they arrive. */
  async function blockJob(id: string) {
    await t.client.query("BEGIN");
    await t.client.query("SELECT 1 FROM provisioning_job WHERE id = $1 FOR UPDATE", [id]);
    let held = true;
    return {
      async release() {
        if (held) await t.client.query("COMMIT");
        held = false;
      },
    };
  }

  /** Until this many requests wait for a lock in this test's database. */
  const waitingFor = (count: number) =>
    vi.waitFor(
      async () => {
        const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(row!.waiting).toBe(count);
      },
      { timeout: 5_000, interval: 20 },
    );
});
