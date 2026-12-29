import type { ProvisioningJobType } from "../../generated/prisma/client.js";

/** A request about a provisioning job that cannot be done. Safe to show to staff. */
export class ProvisioningError extends Error {
  override readonly name: string = "ProvisioningError";
}

export class JobNotFoundError extends ProvisioningError {
  override readonly name = "JobNotFoundError";

  constructor() {
    super("This provisioning job does not exist");
  }
}

export class TenantNotFoundError extends ProvisioningError {
  override readonly name = "TenantNotFoundError";

  constructor() {
    super("This tenant does not exist or was deleted");
  }
}

/** A tenant has at most one job that is queued, running or waiting for a person. */
export class ActiveJobExistsError extends ProvisioningError {
  override readonly name = "ActiveJobExistsError";

  constructor() {
    super("This tenant already has a provisioning job that is not finished");
  }
}

/** The job's status does not allow this. */
export class JobStateError extends ProvisioningError {
  override readonly name = "JobStateError";
}

export class WorkflowNotBuiltError extends ProvisioningError {
  override readonly name = "WorkflowNotBuiltError";

  constructor(type: ProvisioningJobType) {
    super(`There is no workflow for "${type}" jobs yet`);
  }
}
