import { Module } from "@nestjs/common";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditModule } from "../audit/audit.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { StaffController } from "./staff.controller.js";
import { StaffService } from "./staff.service.js";

/** Platform staff management (see README.md). Loaded by the API only. */
@Module({
  imports: [AuditModule, AuthModule],
  controllers: [StaffController],
  providers: [ClientIpResolver, StaffService],
})
export class StaffModule {}
