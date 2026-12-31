import { type DynamicModule, Module } from "@nestjs/common";
import { ConfigModule } from "./core/config/config.module.js";
import { DatabaseModule } from "./core/database/database.module.js";
import { QueueModule } from "./core/queue/queue.module.js";
import { SecretStoreModule } from "./core/secrets/secret-store.module.js";
import type { Settings, WorkerSettings } from "./core/startup.js";
import { AuditModule } from "./modules/audit/audit.module.js";
import { MaintenanceModule } from "./modules/maintenance/maintenance.module.js";
import { ProvisioningWorkerModule } from "./modules/provisioning/provisioning-worker.module.js";
import { TenantsWorkerModule } from "./modules/tenants/worker/tenants-worker.module.js";
import { PodmanModule } from "./modules/deploy/podman/podman.module.js";
import { WorkerCallServerModule } from "./modules/worker-calls/worker/worker-call-server.module.js";

/** The WorkerSettings. What is left out is turned off. */
type WorkerModuleSettings = Settings & Partial<WorkerSettings>;

/**
 * Everything the provisioning worker loads. The settings are loaded once, before Nest
 * starts. Only the worker loads the secrets and deploy modules (through
 * ProvisioningWorkerModule and TenantsWorkerModule), because only it may control Podman,
 * create tenant databases and read a tenant's service key.
 */
@Module({})
export class WorkerModule {
  static forRoot(settings: WorkerModuleSettings): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(settings.config),
        SecretStoreModule.forRoot(settings.secrets),
        DatabaseModule,
        QueueModule.forWorker(),
        AuditModule,
        PodmanModule.forRoot(settings.deploy ?? null),
        WorkerCallServerModule.forRoot(settings.workerCalls),
        ProvisioningWorkerModule,
        TenantsWorkerModule,
        MaintenanceModule.forRoot({
          // Nothing is ever deleted unless the settings clearly allow it.
          secretCleanup: Boolean(settings.deploy) && settings.secretCleanupPaused === false,
        }),
      ],
    };
  }
}
