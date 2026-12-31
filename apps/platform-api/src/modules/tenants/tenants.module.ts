import { Module } from "@nestjs/common";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditModule } from "../audit/audit.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { ProvisioningModule } from "../provisioning/provisioning.module.js";
import { NewTenantService } from "./new-tenant.service.js";
import { TenantsController } from "./tenants.controller.js";
import { TenantsService } from "./tenants.service.js";
import { YesimAccessController } from "./yesim-access.controller.js";
import { YesimAccessService } from "./yesim-access.service.js";

/** The /tenants endpoints, loaded by the API only. */
@Module({
  imports: [AuditModule, AuthModule, ProvisioningModule],
  controllers: [TenantsController, YesimAccessController],
  providers: [TenantsService, NewTenantService, YesimAccessService, ClientIpResolver],
})
export class TenantsModule {}
