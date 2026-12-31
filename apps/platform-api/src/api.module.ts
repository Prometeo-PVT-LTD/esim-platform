import { type DynamicModule, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { ConfigModule } from "./core/config/config.module.js";
import { DatabaseModule } from "./core/database/database.module.js";
import { SafeErrorFilter } from "./core/http/safe-error.filter.js";
import { QueueModule } from "./core/queue/queue.module.js";
import { SecretStoreModule } from "./core/secrets/secret-store.module.js";
import type { Settings } from "./core/startup.js";
import { HealthModule } from "./health/health.module.js";
import { AuthModule } from "./modules/auth/auth.module.js";
import { PermissionsModule } from "./modules/permissions/permissions.module.js";
import { AuditModule } from "./modules/audit/audit.module.js";
import { AuditHttpModule } from "./modules/audit/audit-http.module.js";
import { TenantsModule } from "./modules/tenants/tenants.module.js";
import { PlansModule } from "./modules/plans/plans.module.js";
import { ProvisioningModule } from "./modules/provisioning/provisioning.module.js";
import { StaffModule } from "./modules/staff/staff.module.js";
import { WorkerCallsModule } from "./modules/worker-calls/worker-calls.module.js";

/**
 * Everything the HTTP API loads. The settings are loaded once, before Nest starts.
 * The secrets and deploy modules are left out on purpose: only the worker may control
 * Podman and create tenant databases.
 */
@Module({})
export class ApiModule {
  static forRoot(settings: Settings): DynamicModule {
    return {
      module: ApiModule,
      imports: [
        ConfigModule.forRoot(settings.config),
        SecretStoreModule.forRoot(settings.secrets),
        DatabaseModule,
        QueueModule.forSender(),
        WorkerCallsModule.forRoot(settings.workerCalls),
        HealthModule,
        AuthModule,
        PermissionsModule,
        AuditModule,
        AuditHttpModule,
        StaffModule,
        TenantsModule,
        PlansModule,
        ProvisioningModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: SafeErrorFilter }],
    };
  }
}
