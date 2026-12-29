import { Module } from "@nestjs/common";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { DEPLOY_CONFIG, type DeployConfig } from "../../core/config/deploy-config.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { TENANT_SECRETS, type TenantSecrets } from "../secrets/podman-secret-store.js";
import { SecretsModule } from "../secrets/secrets.module.js";
import { TenantDatabase } from "./database/tenant-database.js";
import { DEPLOY_ADAPTER } from "./deploy-adapter.js";
import { DeploymentRepository } from "./deployment.repository.js";
import { PodmanDeployAdapter } from "./podman-deploy-adapter.js";
import { PodmanClient } from "./podman/podman-client.js";
import { RemovalGuard } from "./removal-guard.js";

/** Deploys tenants. Imported by the worker only. */
@Module({
  imports: [SecretsModule],
  providers: [
    {
      provide: RemovalGuard,
      inject: [PrismaService],
      useFactory: (db: PrismaService) => new RemovalGuard(new DeploymentRepository(db)),
    },
    {
      provide: TenantDatabase,
      inject: [DEPLOY_CONFIG, TENANT_SECRETS, RemovalGuard],
      useFactory: (config: DeployConfig | null, secrets: TenantSecrets, guard: RemovalGuard) =>
        new TenantDatabase(config, secrets, guard),
    },
    {
      provide: DEPLOY_ADAPTER,
      inject: [
        DEPLOY_CONFIG,
        PLATFORM_CONFIG,
        PodmanClient,
        TENANT_SECRETS,
        TenantDatabase,
        RemovalGuard,
      ],
      useFactory: (
        config: DeployConfig | null,
        platform: PlatformConfig,
        podman: PodmanClient,
        secrets: TenantSecrets,
        database: TenantDatabase,
        guard: RemovalGuard,
      ) => new PodmanDeployAdapter(config, platform.APP_ENV, podman, secrets, database, guard),
    },
  ],
  exports: [DEPLOY_ADAPTER],
})
export class DeployModule {}
