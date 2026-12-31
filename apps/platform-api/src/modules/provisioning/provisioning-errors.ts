import type { ProvisioningJobType } from "../../generated/prisma/client.js";

/** A request about a provisioning job that cannot be done. Safe to show to staff. */
export class ProvisioningError extends Error {
  override readonly name: string = "ProvisioningError";
}

export class JobNotFoundError extends ProvisioningError {
  override readonly name = "JobNotFoundError";

  constructor() {
    super("There is no provisioning job with this id");
  }
}

export class TenantNotFoundError extends ProvisioningError {
  override readonly name = "TenantNotFoundError";

  constructor() {
    super("There is no tenant with this id");
  }
}

/** A tenant has at most one job that is queued, running or waiting for a person. */
export class ActiveJobExistsError extends ProvisioningError {
  override readonly name = "ActiveJobExistsError";

  constructor() {
    super(
      "The tenant has another provisioning job that is not finished. Finish or cancel that one first",
    );
  }
}

/** The job's status does not allow this. The message says what is possible instead. */
export class JobStateError extends ProvisioningError {
  override readonly name = "JobStateError";
}

export class WorkflowNotBuiltError extends ProvisioningError {
  override readonly name = "WorkflowNotBuiltError";

  constructor(type: ProvisioningJobType) {
    super(`There is no workflow for "${type}" jobs yet`);
  }
}
