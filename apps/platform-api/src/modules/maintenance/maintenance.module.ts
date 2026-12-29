import { type DynamicModule, Module } from "@nestjs/common";
import { systemClock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { QueueWorker } from "../../core/queue/queue-worker.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { AuditModule } from "../audit/audit.module.js";
import { PodmanClient } from "../deploy/podman/podman-client.js";
import { AuditCheck } from "./audit-check.js";
import { ScheduledJobs } from "./scheduled-jobs.js";
import { SecretCleanup } from "./secret-cleanup.js";

export interface MaintenanceOptions {
  /** Whether leftover secrets are deleted. */
  readonly secretCleanup: boolean;
}

/** The scheduled jobs. Imported by the worker only. */
@Module({})
export class MaintenanceModule {
  static forRoot(options: MaintenanceOptions): DynamicModule {
    return {
      module: MaintenanceModule,
      imports: [AuditModule],
      providers: [
        {
          provide: ScheduledJobs,
          inject: [QueueWorker, PrismaService, AuditWriter, PodmanClient],
          useFactory: (
            worker: QueueWorker,
            prisma: PrismaService,
            audit: AuditWriter,
            podman: PodmanClient,
          ) =>
            new ScheduledJobs(
              worker,
              new AuditCheck(prisma, audit),
              options.secretCleanup ? new SecretCleanup(podman, prisma, audit, systemClock) : null,
            ),
        },
      ],
    };
  }
}
