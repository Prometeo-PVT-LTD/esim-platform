import { Module } from "@nestjs/common";
import { AuditWriter } from "./audit-writer.js";
import { AuditService } from "./audit.service.js";

/**
 * Provides the AuditWriter and the AuditService. Needs PrismaService (DatabaseModule,
 * global). The HTTP endpoints are in AuditHttpModule, which only the API loads.
 */
@Module({
  providers: [AuditWriter, AuditService],
  exports: [AuditWriter, AuditService],
})
export class AuditModule {}
