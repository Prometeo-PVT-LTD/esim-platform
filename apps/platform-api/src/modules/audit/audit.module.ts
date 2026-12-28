import { Module } from "@nestjs/common";
import { AuditWriter } from "./audit-writer.js";
import { AuditService } from "./audit.service.js";

/**
 * Provides the AuditWriter and the AuditService. Needs PrismaService (DatabaseModule,
 * global). There is no controller: the endpoints wait for the authorization guard.
 */
@Module({
  providers: [AuditWriter, AuditService],
  exports: [AuditWriter, AuditService],
})
export class AuditModule {}
