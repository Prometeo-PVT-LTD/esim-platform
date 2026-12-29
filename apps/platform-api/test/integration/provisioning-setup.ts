import { randomUUID } from "node:crypto";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueSender } from "../../src/core/queue/queue-sender.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { ProvisioningService } from "../../src/modules/provisioning/provisioning.service.js";
import type { WorkflowSteps } from "../../src/modules/provisioning/workflow-steps.js";
import { createTestDatabase } from "./test-database.js";

/** A throwaway database with a queue, one staff member and the job service. */
export async function setUpProvisioning(steps: WorkflowSteps) {
  const db = await createTestDatabase();
  const prisma = new PrismaService(db.url);
  const connection = new QueueConnection(db.url, "worker");
  await connection.onApplicationBootstrap();
  const sender = new QueueSender(connection);
  const audit = new AuditWriter(prisma);
  const service = new ProvisioningService(prisma, sender, audit, steps);

  const role = await prisma.platformRole.findUniqueOrThrow({ where: { code: "owner" } });
  const { id: staffId } = await prisma.platformUser.create({
    data: { username: "owner", email: "owner@example.com", name: "Owner", roleId: role.id },
  });

  return {
    db,
    prisma,
    connection,
    sender,
    audit,
    service,
    staffId,
    async newTenant(deletedAt: Date | null = null): Promise<string> {
      const { id } = await prisma.tenant.create({
        data: {
          name: "Test",
          slug: `t${randomUUID().replaceAll("-", "").slice(0, 20)}`,
          ownerName: "Owner",
          ownerEmail: "owner@example.com",
          createdById: staffId,
          deletedAt,
        },
      });
      return id;
    },
    /** A queued job of a new tenant. */
    async newJob(): Promise<string> {
      const tenantId = await this.newTenant();
      return service.create({ tenantId, type: "create", staffId, requestId: null });
    },
    /** The waits, in seconds, of the job's messages after the first one. */
    async laterMessages(jobId: string): Promise<number[]> {
      const rows = await prisma.$queryRaw<{ wait: number }[]>`
        SELECT round(extract(epoch FROM start_after - created_on))::int AS wait
        FROM pgboss.job WHERE name = 'provisioning' AND data->>'jobId' = ${jobId}
        ORDER BY created_on OFFSET 1`;
      return rows.map((row) => row.wait);
    },
    async events(jobId: string) {
      const rows = await prisma.platformAuditEvent.findMany({
        where: { details: { path: ["jobId"], equals: jobId } },
        orderBy: { createdAt: "asc" },
      });
      return rows.map(({ action, details, platformUserId }) => ({
        action,
        platformUserId,
        details: details as Record<string, unknown>,
      }));
    },
    async tearDown(): Promise<void> {
      await connection.onModuleDestroy();
      await prisma.$disconnect();
      await db.drop();
    },
  };
}

export type ProvisioningSetup = Awaited<ReturnType<typeof setUpProvisioning>>;

export async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
