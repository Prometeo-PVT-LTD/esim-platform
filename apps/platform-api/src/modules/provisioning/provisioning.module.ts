import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { ProvisioningController } from "./provisioning.controller.js";
import { ProvisioningService } from "./provisioning.service.js";
import { PLATFORM_WORKFLOW_STEPS, WORKFLOW_STEPS } from "./workflow-steps.js";

/**
 * The API's side of provisioning: create, resume, cancel and view jobs. It never imports the
 * deploy or secrets modules. The worker, which runs the jobs, loads ProvisioningWorkerModule.
 */
@Module({
  imports: [AuditModule],
  controllers: [ProvisioningController],
  providers: [ProvisioningService, { provide: WORKFLOW_STEPS, useValue: PLATFORM_WORKFLOW_STEPS }],
  exports: [ProvisioningService],
})
export class ProvisioningModule {}
