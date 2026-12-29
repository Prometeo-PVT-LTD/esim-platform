import { Module } from "@nestjs/common";
import { APP_GUARD, DiscoveryModule } from "@nestjs/core";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditModule } from "../audit/audit.module.js";
import { AuthModule } from "../auth/auth.module.js";
import { AccessGuard } from "./access.guard.js";
import { RouteDeclarationCheck } from "./route-declarations.js";

/**
 * The access check on every route (see README.md): AccessGuard runs globally, and
 * RouteDeclarationCheck stops the API from starting while a route declares no access.
 */
@Module({
  imports: [AuthModule, AuditModule, DiscoveryModule],
  providers: [
    ClientIpResolver,
    { provide: APP_GUARD, useClass: AccessGuard },
    RouteDeclarationCheck,
  ],
})
export class PermissionsModule {}
