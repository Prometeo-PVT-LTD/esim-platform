import type { ProvisioningJobType } from "../../generated/prisma/client.js";

/**
 * The step keys of each job type, in the order they run. Only names, because the API creates
 * the step rows but must never load the code that runs them. The worker holds that code.
 */
export type WorkflowSteps = Readonly<Partial<Record<ProvisioningJobType, readonly string[]>>>;

/** Nest injection token for the WorkflowSteps. */
export const WORKFLOW_STEPS = Symbol("WORKFLOW_STEPS");

/** No workflow is built yet. The first is create-tenant (P0-A09). */
export const PLATFORM_WORKFLOW_STEPS: WorkflowSteps = {};

/** Steps of the create job that a new Yesim token or SFTP login runs again. */
export const VERIFY_YESIM_API_STEP = "verify_yesim_api";
export const VERIFY_SFTP_STEP = "verify_sftp";
export const DEPLOY_RUNTIME_STEP = "deploy_runtime";

/** The runner adds this step itself when a job is cancelled. */
export const CLEAN_UP_STEP = "clean_up";

const STEP_KEY = /^[a-z][a-z0-9_]{0,63}$/;

/** Stops the app at startup if a list of steps has a mistake. */
export function checkWorkflowSteps(workflows: WorkflowSteps): void {
  for (const [type, steps] of Object.entries(workflows)) {
    if (steps.length === 0) throw new Error(`Workflow ${type} has no steps`);
    if (new Set(steps).size !== steps.length) throw new Error(`Workflow ${type} repeats a step`);
    for (const step of steps) {
      if (!STEP_KEY.test(step)) throw new Error(`Workflow ${type}: bad step name "${step}"`);
      if (step === CLEAN_UP_STEP) throw new Error(`Workflow ${type}: ${step} is a reserved name`);
    }
  }
}
