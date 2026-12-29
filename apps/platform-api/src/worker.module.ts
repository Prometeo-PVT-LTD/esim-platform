import { type DynamicModule, Module } from "@nestjs/common";
import { ConfigModule } from "./core/config/config.module.js";
import { DatabaseModule } from "./core/database/database.module.js";
import { SecretStoreModule } from "./core/secrets/secret-store.module.js";
import type { DeployConfig } from "./core/config/deploy-config.js";
import type { Settings } from "./core/startup.js";
import { KeepAliveService } from "./keep-alive.service.js";
import { AuditModule } from "./modules/audit/audit.module.js";
import { TenantsModule } from "./modules/tenants/tenants.module.js";
import { ProvisioningModule } from "./modules/provisioning/provisioning.module.js";
import { SecretsModule } from "./modules/secrets/secrets.module.js";
import { DeployModule } from "./modules/deploy/deploy.module.js";
import { PodmanModule } from "./modules/deploy/podman/podman.module.js";

/**
 * Everything the provisioning worker loads. The settings are loaded once, before Nest
 * starts. Only the worker loads the secrets and deploy modules, because only it may
 * control Podman and create tenant databases.
 */
@Module({})
export class WorkerModule {
  static forRoot(settings: Settings & { deploy?: DeployConfig | null }): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(settings.config),
        SecretStoreModule.forRoot(settings.secrets),
        DatabaseModule,
        AuditModule,
        TenantsModule,
        ProvisioningModule,
        PodmanModule.forRoot(settings.deploy ?? null),
        SecretsModule,
        DeployModule,
      ],
      providers: [KeepAliveService],
    };
  }
}
