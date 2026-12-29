import { Module } from "@nestjs/common";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuthModule } from "../auth/auth.module.js";
import { AuditController } from "./audit.controller.js";
import { AuditModule } from "./audit.module.js";

/**
 * The /audit endpoints, loaded by the API only. Kept apart from AuditModule, which the
 * worker loads too and which has no HTTP.
 */
@Module({
  imports: [AuditModule, AuthModule],
  controllers: [AuditController],
  providers: [ClientIpResolver],
})
export class AuditHttpModule {}
