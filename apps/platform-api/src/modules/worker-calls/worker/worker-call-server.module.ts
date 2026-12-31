import { type DynamicModule, Module } from "@nestjs/common";
import type { WorkerCallConfig } from "../../../core/config/worker-call-config.js";
import { PrismaService } from "../../../core/database/prisma.service.js";
import { AuditWriter } from "../../audit/audit-writer.js";
import { AuditModule } from "../../audit/audit.module.js";
import { PodmanClient } from "../../deploy/podman/podman-client.js";
import { TENANT_SECRETS, type TenantSecrets } from "../../secrets/podman-secret-store.js";
import { SecretsModule } from "../../secrets/secrets.module.js";
import { FormSecretWriter } from "./form-secret-writer.js";
import { WorkerCallServer } from "./worker-call-server.js";

/** The worker's side of the calls from the API. Imported by the worker only. */
@Module({})
export class WorkerCallServerModule {
  static forRoot(config: WorkerCallConfig | null): DynamicModule {
    return {
      module: WorkerCallServerModule,
      imports: [AuditModule, SecretsModule],
      providers: [
        {
          provide: WorkerCallServer,
          inject: [PodmanClient, TENANT_SECRETS, PrismaService, AuditWriter],
          useFactory: (
            podman: PodmanClient,
            secrets: TenantSecrets,
            prisma: PrismaService,
            audit: AuditWriter,
          ) => new WorkerCallServer(config, new FormSecretWriter(podman, secrets, prisma, audit)),
        },
      ],
    };
  }
}
