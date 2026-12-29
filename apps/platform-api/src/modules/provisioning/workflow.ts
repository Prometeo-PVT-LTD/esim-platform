import type { ProvisioningJobType } from "../../generated/prisma/client.js";
import { checkWorkflowSteps, type WorkflowSteps } from "./workflow-steps.js";

/** What a step leaves for later steps and for staff: names and ids only, never a secret. */
export type StepOutput = Readonly<
  Record<string, string | number | boolean | null | readonly string[]>
>;

export interface StepContext {
  readonly jobId: string;
  readonly tenantId: string;
  /** Counts from 1. */
  readonly attempt: number;
  /** What the finished steps of this job returned, by step key. */
  readonly outputs: Readonly<Record<string, StepOutput>>;
  /**
   * Aborted when the result is no longer wanted: the worker is stopping, or it lost the job's
   * lock. Pass it to slow calls. The step runs again later.
   */
  readonly signal: AbortSignal;
}

export interface RetryRule {
  /** The wait before each new attempt. Two waits mean up to three attempts. */
  readonly delaysSeconds: readonly number[];
}

export const DEFAULT_RETRY: RetryRule = { delaysSeconds: [5, 30] };

export interface WorkflowStep {
  readonly key: string;
  readonly retry?: RetryRule;
  /**
   * Does the work. It must be safe to run again after any interruption. Throw a StepError
   * for a problem staff may read about, and a NeedsPersonError when a retry cannot help.
   */
  run(context: StepContext): Promise<StepOutput | void>;
}

export interface Workflow {
  readonly steps: readonly WorkflowStep[];
  /**
   * Runs when the job is cancelled, whatever it had done by then: nothing, some steps, or
   * part of one. It removes only what this job made, and like a step can be run again.
   */
  readonly cleanUp: Omit<WorkflowStep, "key">;
}

/** The code that runs each job type. Worker only. */
export type Workflows = Readonly<Partial<Record<ProvisioningJobType, Workflow>>>;

/** Nest injection token for the Workflows. */
export const WORKFLOWS = Symbol("WORKFLOWS");

/** No workflow is built yet. The first is create-tenant (P0-A09). */
export const PLATFORM_WORKFLOWS: Workflows = {};

/** Stops the worker at startup if its code and the step names the API uses differ. */
export function checkWorkflows(workflows: Workflows, names: WorkflowSteps): void {
  checkWorkflowSteps(names);
  const types = new Set([...Object.keys(workflows), ...Object.keys(names)]);
  for (const type of types as Set<ProvisioningJobType>) {
    const built = workflows[type]?.steps.map((step) => step.key).join(", ");
    if (built !== names[type]?.join(", ")) {
      throw new Error(`Workflow ${type}: the worker's steps differ from workflow-steps.ts`);
    }
  }
}
