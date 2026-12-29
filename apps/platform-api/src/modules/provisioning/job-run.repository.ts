import { Prisma, type ProvisioningStepStatus } from "../../generated/prisma/client.js";
import { CLEAN_UP_STEP } from "./workflow-steps.js";
import type { StepOutput } from "./workflow.js";

const RUN_COLUMNS = {
  id: true,
  tenantId: true,
  type: true,
  status: true,
  cancelRequestedAt: true,
  steps: {
    orderBy: { position: "asc" },
    select: {
      id: true,
      stepKey: true,
      position: true,
      status: true,
      attempts: true,
      startedAt: true,
      finishedAt: true,
      output: true,
    },
  },
} as const satisfies Prisma.ProvisioningJobSelect;

export type RunnableJob = Prisma.ProvisioningJobGetPayload<{ select: typeof RUN_COLUMNS }>;
export type RunnableStep = RunnableJob["steps"][number];

/** One attempt at a step. */
export interface Attempt {
  readonly stepId: string;
  readonly number: number;
  readonly startedAt: Date;
}

/** Another run changed the job, so this one must stop and save nothing more. */
export class JobTakenOverError extends Error {
  override readonly name = "JobTakenOverError";

  constructor() {
    super("Another run changed this provisioning job");
  }
}

/**
 * Saves the progress of a job. Each change is made only if the row is still as this run left
 * it, so a run that lost its lock can never overwrite the results of the next one.
 */
export class JobRunRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  async find(jobId: string): Promise<RunnableJob | null> {
    return this.db.provisioningJob.findUnique({ where: { id: jobId }, select: RUN_COLUMNS });
  }

  /** The ids of all jobs that should be running. */
  async unfinishedIds(): Promise<string[]> {
    const jobs = await this.db.provisioningJob.findMany({
      where: { status: { in: ["queued", "running"] } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    return jobs.map((job) => job.id);
  }

  /** Null if the job was stopped or cancelled since it was read. Nothing is changed then. */
  async startAttempt(
    job: RunnableJob,
    step: RunnableStep,
    startedAt: Date,
  ): Promise<Attempt | null> {
    const number = step.attempts + 1;
    const jobs = await this.db.provisioningJob.updateMany({
      where: {
        id: job.id,
        status: { in: ["queued", "running"] },
        cancelRequestedAt: job.cancelRequestedAt ? { not: null } : null,
      },
      data: { status: "running", currentStep: step.stepKey },
    });
    if (jobs.count !== 1) return null;
    const steps = await this.db.provisioningJobStep.updateMany({
      where: {
        id: step.id,
        status: step.status,
        attempts: step.attempts,
        startedAt: step.startedAt,
      },
      data: { status: "running", attempts: number, startedAt, finishedAt: null },
    });
    if (steps.count !== 1) throw new JobTakenOverError();
    await this.db.provisioningJob.updateMany({
      where: { id: job.id, startedAt: null },
      data: { startedAt },
    });
    return { stepId: step.id, number, startedAt };
  }

  /** Ends an attempt. "pending" means it will be tried again. */
  async endAttempt(
    attempt: Attempt,
    result: {
      readonly status: Extract<
        ProvisioningStepStatus,
        "done" | "pending" | "failed" | "waiting_manual"
      >;
      readonly finishedAt: Date;
      readonly error: string | null;
      readonly output: StepOutput | null;
    },
  ): Promise<void> {
    const { count } = await this.db.provisioningJobStep.updateMany({
      where: {
        id: attempt.stepId,
        status: "running",
        attempts: attempt.number,
        startedAt: attempt.startedAt,
      },
      data: { ...result, output: result.output ?? Prisma.DbNull },
    });
    if (count !== 1) throw new JobTakenOverError();
  }

  /**
   * Adds the clean-up as the job's last step. Steps that never ran become "skipped", and one
   * that was not finished becomes "failed" and keeps its error.
   */
  async addCleanUp(job: RunnableJob): Promise<void> {
    const steps = this.db.provisioningJobStep;
    const where = { provisioningJobId: job.id };
    await steps.updateMany({
      where: { ...where, status: "pending", attempts: 0 },
      data: { status: "skipped" },
    });
    await steps.updateMany({
      where: { ...where, status: "running" },
      data: { status: "failed", error: "The worker stopped during this step" },
    });
    await steps.updateMany({
      where: { ...where, status: { in: ["pending", "waiting_manual"] } },
      data: { status: "failed" },
    });
    const position = Math.max(...job.steps.map((step) => step.position)) + 1;
    await steps.create({ data: { ...where, stepKey: CLEAN_UP_STEP, position } });
  }

  /** Ends the job, or stops it until a person has fixed something. */
  async stopJob(
    jobId: string,
    status: "succeeded" | "failed" | "waiting_manual" | "cancelled",
    now: Date,
  ): Promise<void> {
    const { count } = await this.db.provisioningJob.updateMany({
      where: { id: jobId, status: "running" },
      data: {
        status,
        ...(status === "waiting_manual" ? {} : { finishedAt: now }),
        ...(status === "succeeded" || status === "cancelled" ? { currentStep: null } : {}),
      },
    });
    if (count !== 1) throw new JobTakenOverError();
  }
}
