import { Module } from "@nestjs/common";
import { DEPLOY_CONFIG, type DeployConfig } from "../../../core/config/deploy-config.js";
import { PrismaService } from "../../../core/database/prisma.service.js";
import { QueueSender } from "../../../core/queue/queue-sender.js";
import { QueueWorker } from "../../../core/queue/queue-worker.js";
import { AuditWriter } from "../../audit/audit-writer.js";
import { AuditModule } from "../../audit/audit.module.js";
import { TENANT_SECRETS, type TenantSecrets } from "../../secrets/podman-secret-store.js";
import { SecretsModule } from "../../secrets/secrets.module.js";
import { LimitsPush } from "./limits-push.js";
import { LimitsSweep } from "./limits-sweep.js";
import { LimitsWorker } from "./limits-worker.js";
import { TenantApiClient } from "./tenant-api-client.js";

/**
 * The worker's side of tenants: calls their /internal/v1 API and sends them their limits.
 * Imported by the worker only, because it reads tenant secrets.
 */
@Module({
  imports: [AuditModule, SecretsModule],
  providers: [
    {
      provide: TenantApiClient,
      inject: [TENANT_SECRETS],
      useFactory: (secrets: TenantSecrets) => new TenantApiClient(secrets),
    },
    {
      provide: LimitsWorker,
      inject: [
        QueueWorker,
        QueueSender,
        PrismaService,
        AuditWriter,
        TenantApiClient,
        DEPLOY_CONFIG,
      ],
      useFactory: (
        worker: QueueWorker,
        sender: QueueSender,
        prisma: PrismaService,
        audit: AuditWriter,
        client: TenantApiClient,
        deploy: DeployConfig | null,
      ) =>
        new LimitsWorker(
          worker,
          new LimitsPush(prisma, audit, client),
          new LimitsSweep(prisma, sender),
          deploy !== null,
        ),
    },
  ],
  exports: [TenantApiClient],
})
export class TenantsWorkerModule {}
