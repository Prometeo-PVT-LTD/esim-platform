import { Module } from "@nestjs/common";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditModule } from "../audit/audit.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { TenantsController } from "./tenants.controller.js";
import { TenantsService } from "./tenants.service.js";

/** The /tenants endpoints, loaded by the API only. */
@Module({
  imports: [AuditModule, AuthModule],
  controllers: [TenantsController],
  providers: [TenantsService, ClientIpResolver],
})
export class TenantsModule {}
