import { Module } from "@nestjs/common";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditModule } from "../audit/audit.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { PlansController } from "./plans.controller.js";
import { PlansService } from "./plans.service.js";

/** The /plans endpoints, loaded by the API only. copyPlanLimits is a plain function. */
@Module({
  imports: [AuditModule, AuthModule],
  controllers: [PlansController],
  providers: [PlansService, ClientIpResolver],
})
export class PlansModule {}
