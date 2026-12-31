import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaService } from "../../src/core/database/prisma.service.js";
import {
  ActiveJobExistsError,
  JobNotFoundError,
  TenantNotFoundError,
  WorkflowNotBuiltError,
} from "../../src/modules/provisioning/provisioning-errors.js";
import type { ProvisioningService } from "../../src/modules/provisioning/provisioning.service.js";
import { type ProvisioningSetup, setUpProvisioning } from "./provisioning-setup.js";

let setup: ProvisioningSetup;
let service: ProvisioningService;
let prisma: PrismaService;
let staffId: string;
let tenantId: string;

beforeAll(async () => {
  setup = await setUpProvisioning({ create: ["first", "second", "third"] });
  ({ service, prisma, staffId } = setup);
});

beforeEach(async () => {
  tenantId = await setup.newTenant();
});

afterAll(() => setup?.tearDown());

const input = (changes: object = {}) => ({
  tenantId,
  type: "create" as const,
  staffId,
  requestId: "req-1",
  ...changes,
});

/** Everything that exists in the database for all jobs together. */
async function totals() {
  const [row] = await prisma.$queryRaw<Record<string, number>[]>`
    SELECT (SELECT count(*)::int FROM provisioning_job) AS jobs,
           (SELECT count(*)::int FROM provisioning_job_step) AS steps,
           (SELECT count(*)::int FROM pgboss.job WHERE name = 'provisioning') AS messages,
           (SELECT count(*)::int FROM platform_audit_event) AS events`;
  return row;
}

describe("ProvisioningService.create", () => {
  it("saves the job, its steps, one message with only the job id, and the audit event", async () => {
    const jobId = await service.create(input());

    const job = await service.get(jobId);
    expect(job).toMatchObject({
      tenantId,
      type: "create",
      status: "queued",
      currentStep: null,
      requestedById: staffId,
      startedAt: null,
      cancelRequestedAt: null,
    });
    expect(job.steps.map((s) => [s.position, s.stepKey, s.status, s.attempts])).toEqual([
      [1, "first", "pending", 0],
      [2, "second", "pending", 0],
      [3, "third", "pending", 0],
    ]);

    const messages = await prisma.$queryRaw<{ data: unknown }[]>`
      SELECT data FROM pgboss.job WHERE name = 'provisioning' AND data->>'jobId' = ${jobId}`;
    expect(messages).toEqual([{ data: { jobId } }]);

    const events = await prisma.platformAuditEvent.findMany({ where: { tenantId } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "provisioning.start",
      platformUserId: staffId,
      requestId: "req-1",
      details: { actor: "staff", jobId, type: "create" },
    });
  });

  it("refuses a second job for the same tenant, and leaves nothing of it behind", async () => {
    await service.create(input());
    const before = await totals();
    await expect(service.create(input())).rejects.toBeInstanceOf(ActiveJobExistsError);
    expect(await totals()).toEqual(before);
  });

  it("lets only one of several requests at the same time win", async () => {
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => service.create(input())));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(ActiveJobExistsError);
      }
    }
    expect(await service.listForTenant(tenantId, 50)).toHaveLength(1);
  });

  it("allows a new job once the last one is finished", async () => {
    const first = await service.create(input());
    await prisma.provisioningJob.update({ where: { id: first }, data: { status: "failed" } });
    const second = await service.create(input());
    expect((await service.listForTenant(tenantId, 50)).map((job) => job.id)).toEqual([
      second,
      first,
    ]);
  });

  it("refuses a missing or deleted tenant, and a type without a workflow", async () => {
    const before = await totals();
    for (const id of [randomUUID(), "not-a-uuid", await setup.newTenant(new Date())]) {
      await expect(service.create(input({ tenantId: id }))).rejects.toBeInstanceOf(
        TenantNotFoundError,
      );
    }
    await expect(service.create(input({ type: "backup" }))).rejects.toBeInstanceOf(
      WorkflowNotBuiltError,
    );
    expect(await totals()).toEqual(before);
  });
});

describe("a rollback leaves no job, no message and no audit event", () => {
  it("when the last part, the audit event, cannot be saved", async () => {
    const before = await totals();
    await expect(service.create(input({ requestId: "" }))).rejects.toThrow(/requestId/);
    expect(await totals()).toEqual(before);
  });

  it("when the caller's own transaction fails after createIn", async () => {
    const before = await totals();
    await expect(
      prisma.$transaction(async (tx) => {
        await service.createIn(tx, input());
        throw new Error("undo");
      }),
    ).rejects.toThrow("undo");
    expect(await totals()).toEqual(before);
  });
});

describe("viewing jobs", () => {
  it("says when a job does not exist", async () => {
    await expect(service.get(randomUUID())).rejects.toBeInstanceOf(JobNotFoundError);
    await expect(service.get("not-a-uuid")).rejects.toBeInstanceOf(JobNotFoundError);
    for (const id of [randomUUID(), "not-a-uuid"]) {
      await expect(service.listForTenant(id, 50)).rejects.toBeInstanceOf(TenantNotFoundError);
    }
  });
});
