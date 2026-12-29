import { Module } from "@nestjs/common";
import { systemClock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { QueueSender } from "../../core/queue/queue-sender.js";
import { QueueWorker } from "../../core/queue/queue-worker.js";
import { SECRET_STORE, type SecretStore } from "../../core/secrets/secret-store.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { AuditModule } from "../audit/audit.module.js";
import { DeployModule } from "../deploy/deploy.module.js";
import { SecretsModule } from "../secrets/secrets.module.js";
import { JobLocks } from "./job-lock.js";
import { JobRunner } from "./job-runner.js";
import { ProvisioningWorker } from "./provisioning-worker.js";
import { PLATFORM_WORKFLOW_STEPS, WORKFLOW_STEPS, type WorkflowSteps } from "./workflow-steps.js";
import { checkWorkflows, PLATFORM_WORKFLOWS, WORKFLOWS, type Workflows } from "./workflow.js";

/**
 * The worker's side of provisioning: runs the jobs. Imported by the worker only, because
 * the deploy and secrets modules control Podman and read tenant secrets.
 */
@Module({
  imports: [AuditModule, SecretsModule, DeployModule],
  providers: [
    { provide: WORKFLOW_STEPS, useValue: PLATFORM_WORKFLOW_STEPS },
    { provide: WORKFLOWS, useValue: PLATFORM_WORKFLOWS },
    {
      provide: JobLocks,
      inject: [SECRET_STORE],
      useFactory: async (secrets: SecretStore) => new JobLocks(await secrets.get("DATABASE_URL")),
    },
    {
      provide: JobRunner,
      inject: [PrismaService, QueueSender, AuditWriter, JobLocks, WORKFLOWS, WORKFLOW_STEPS],
      useFactory: (
        prisma: PrismaService,
        queue: QueueSender,
        audit: AuditWriter,
        locks: JobLocks,
        workflows: Workflows,
        names: WorkflowSteps,
      ) => {
        checkWorkflows(workflows, names);
        return new JobRunner(prisma, queue, audit, locks, workflows, systemClock);
      },
    },
    {
      provide: ProvisioningWorker,
      inject: [PrismaService, QueueSender, QueueWorker, JobRunner],
      useFactory: (
        prisma: PrismaService,
        sender: QueueSender,
        worker: QueueWorker,
        runner: JobRunner,
      ) => new ProvisioningWorker(prisma, sender, worker, runner),
    },
  ],
})
export class ProvisioningWorkerModule {}
