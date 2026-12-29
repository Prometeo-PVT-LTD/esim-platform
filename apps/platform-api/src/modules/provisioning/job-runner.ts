import { Logger } from "@nestjs/common";
import type { Clock } from "../../core/clock.js";
import type { PrismaService } from "../../core/database/prisma.service.js";
import type { QueueSender } from "../../core/queue/queue-sender.js";
import { PROVISIONING_QUEUE } from "../../core/queue/queues.js";
import { isUuid } from "../../core/uuid.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { AuditWriter } from "../audit/audit-writer.js";
import type { JobLock, JobLocks } from "./job-lock.js";
import {
  type Attempt,
  JobRunRepository,
  JobTakenOverError,
  type RunnableJob,
  type RunnableStep,
} from "./job-run.repository.js";
import { NeedsPersonError, safeStepError, StepError } from "./step-errors.js";
import { ProvisioningRepository } from "./provisioning.repository.js";
import { CLEAN_UP_STEP } from "./workflow-steps.js";
import {
  DEFAULT_RETRY,
  type StepContext,
  type StepOutput,
  type Workflows,
  type WorkflowStep,
} from "./workflow.js";

/** When another run has the job, look again after this time. */
export const BUSY_DELAY_SECONDS = 30;

/** The step's result was given up. The message is given out again and the step runs again. */
export class RunInterruptedError extends Error {
  override readonly name = "RunInterruptedError";

  constructor() {
    super("The run was interrupted");
  }
}

export interface RunSignals {
  /** The worker is stopping: finish the current step, then leave the rest for later. */
  readonly stopping: AbortSignal;
  /** Stop waiting for the current step, too. */
  readonly giveUp: AbortSignal;
}

type StepResult =
  | { readonly ok: true; readonly output: StepOutput | null }
  | { readonly ok: false; readonly error: unknown };

/**
 * Runs one provisioning job from its first step that is not done. Everything it needs to
 * continue is in the database, so any worker can go on after a crash. It never keeps a
 * transaction open while a step runs.
 */
export class JobRunner {
  readonly #logger = new Logger("Provisioning");

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueSender,
    private readonly audit: AuditWriter,
    private readonly locks: Pick<JobLocks, "tryLock">,
    private readonly workflows: Workflows,
    private readonly clock: Clock,
  ) {}

  /** Handles one message. Safe to call again for the same job at any time. */
  async run(jobId: string, signals: RunSignals): Promise<void> {
    if (!(await this.#findRunnable(jobId))) return;
    const lock = await this.locks.tryLock(jobId);
    if (!lock) {
      // Not dropped: the other run may be a worker that is just dying.
      await this.#sendAgain(jobId, BUSY_DELAY_SECONDS);
      return;
    }

    // A step that was given up may still be busy. The lock is kept until it has ended.
    let abandoned: Promise<unknown> | undefined;
    try {
      while (await this.#runNext(jobId, lock, signals, (step) => (abandoned = step)));
    } finally {
      if (abandoned) void abandoned.finally(() => lock.release());
      else await lock.release();
    }
  }

  /** Runs the next step. Returns true if the job can go on at once. */
  async #runNext(
    jobId: string,
    lock: JobLock,
    signals: RunSignals,
    abandon: (step: Promise<unknown>) => void,
  ): Promise<boolean> {
    if (lock.lost.aborted) throw new RunInterruptedError();
    // Read again each time: the job can have changed while the step ran.
    const job = await this.#findRunnable(jobId);
    if (!job) return false;

    const step = job.cancelRequestedAt
      ? job.steps.find(({ stepKey }) => stepKey === CLEAN_UP_STEP)
      : job.steps.find(({ status }) => status !== "done");
    if (job.cancelRequestedAt && !step) {
      await this.prisma.$transaction((tx) => new JobRunRepository(tx).addCleanUp(job));
      return true;
    }
    if (!step || step.status === "done") return this.#finish(job);
    if (signals.stopping.aborted) {
      await this.#sendAgain(jobId, 0);
      return false;
    }

    const definition = this.#definition(job, step);
    const { delaysSeconds } = definition.retry ?? DEFAULT_RETRY;
    const maxAttempts = delaysSeconds.length + 1;
    const wait = this.#remainingWait(step, delaysSeconds);
    if (wait > 0) {
      await this.#sendAgain(jobId, wait);
      return false;
    }

    const attempt = await this.prisma.$transaction((tx) =>
      new JobRunRepository(tx).startAttempt(job, step, this.clock.now()),
    );
    if (!attempt) return true; // read the job again

    // "running" here means the last attempt was cut off by a crash. A crash on the last
    // attempt gets one more. After that the step itself may be what stops the worker.
    if (step.status === "running" && step.attempts > maxAttempts) {
      const error = new StepError("The worker stopped each time it ran this step");
      return this.#saveFailure(job, step, attempt, error, null);
    }

    const giveUp = AbortSignal.any([signals.giveUp, lock.lost]);
    const work = runStep(definition, {
      jobId,
      tenantId: job.tenantId,
      attempt: attempt.number,
      outputs: outputsOf(job),
      signal: giveUp,
    });
    const result = await Promise.race([work, aborted(giveUp)]);
    if (result === null) {
      abandon(work);
      throw new RunInterruptedError();
    }
    if (result.ok) return this.#saveDone(job, step, attempt, result.output);
    const delay = attempt.number < maxAttempts ? delaysSeconds[attempt.number - 1]! : null;
    return this.#saveFailure(job, step, attempt, result.error, delay);
  }

  async #saveDone(
    job: RunnableJob,
    step: RunnableStep,
    attempt: Attempt,
    output: StepOutput | null,
  ): Promise<true> {
    await this.prisma.$transaction(async (tx) => {
      const finishedAt = this.clock.now();
      const result = { status: "done", finishedAt, error: null, output } as const;
      await new JobRunRepository(tx).endAttempt(attempt, result);
      await this.#auditStep(tx, "provisioning.step_done", job, step, attempt, {});
    });
    this.#logger.log(`Job ${job.id}: step ${step.stepKey} done`);
    return true;
  }

  /** retryDelay null: this was the last attempt. */
  async #saveFailure(
    job: RunnableJob,
    step: RunnableStep,
    attempt: Attempt,
    cause: unknown,
    retryDelay: number | null,
  ): Promise<boolean> {
    const error = safeStepError(cause);
    const isCleanUp = step.stepKey === CLEAN_UP_STEP;

    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await new ProvisioningRepository(tx).lockJob(job.id);
      // Cancelled while the step ran: no retry and no waiting, the clean-up is next.
      const cancelled = !isCleanUp && Boolean(locked?.cancelRequestedAt);
      // A clean-up never waits for a person: the job is failed, and resume tries it again.
      const needsPerson = !cancelled && !isCleanUp && cause instanceof NeedsPersonError;
      const final = cancelled || retryDelay === null || cause instanceof NeedsPersonError;
      const outcome = needsPerson ? "waiting_manual" : final ? "failed" : "pending";

      const runs = new JobRunRepository(tx);
      const now = this.clock.now();
      await runs.endAttempt(attempt, { status: outcome, finishedAt: now, error, output: null });
      if (outcome === "pending") {
        const message = { jobId: job.id };
        await this.queue.send(tx, PROVISIONING_QUEUE, message, { delaySeconds: retryDelay! });
      } else if (!cancelled) {
        await runs.stopJob(job.id, outcome, now);
      }
      const result = outcome === "pending" ? "retry" : outcome;
      await this.#auditStep(tx, "provisioning.step_failed", job, step, attempt, { result, error });
      return cancelled ? "cancelled" : outcome;
    });

    const next = outcome === "pending" ? `trying again in ${retryDelay} seconds` : outcome;
    this.#logger.warn(
      `Job ${job.id}: step ${step.stepKey}, attempt ${attempt.number}: ${error} (${next})`,
    );
    return outcome === "cancelled";
  }

  /**
   * All steps are done, or the clean-up is. Returns true if the job was cancelled just before
   * it could succeed: the clean-up is then next.
   */
  async #finish(job: RunnableJob): Promise<boolean> {
    const status = job.cancelRequestedAt ? "cancelled" : "succeeded";
    const finished = await this.prisma.$transaction(async (tx) => {
      const locked = await new ProvisioningRepository(tx).lockJob(job.id);
      if (locked?.status !== "running") throw new JobTakenOverError();
      if (status === "succeeded" && locked.cancelRequestedAt) return false;
      await new JobRunRepository(tx).stopJob(job.id, status, this.clock.now());
      await this.audit.append(tx, {
        actor: { type: "system" },
        tenantId: job.tenantId,
        action: `provisioning.${status}`,
        requestId: null,
        details: { jobId: job.id, type: job.type },
      });
      return true;
    });
    if (finished) this.#logger.log(`Job ${job.id}: ${status}`);
    return !finished;
  }

  async #auditStep(
    tx: Prisma.TransactionClient,
    action: string,
    job: RunnableJob,
    step: RunnableStep,
    attempt: Attempt,
    details: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.audit.append(tx, {
      actor: { type: "system" },
      tenantId: job.tenantId,
      action,
      requestId: null,
      details: { jobId: job.id, step: step.stepKey, attempt: attempt.number, ...details },
    });
  }

  /** The job, or null if there is nothing to run: a message can be old or come twice. */
  async #findRunnable(jobId: string): Promise<RunnableJob | null> {
    const job = isUuid(jobId) ? await new JobRunRepository(this.prisma).find(jobId) : null;
    if (!job) this.#logger.warn("A message was ignored: its provisioning job does not exist");
    return job && (job.status === "queued" || job.status === "running") ? job : null;
  }

  /** The code of a step. A job from another version can hold a step this one does not know. */
  #definition(job: RunnableJob, step: RunnableStep): WorkflowStep {
    const key = step.stepKey;
    const workflow = this.workflows[job.type];
    if (workflow && key === CLEAN_UP_STEP) {
      const { cleanUp } = workflow;
      return { key, retry: cleanUp.retry, run: (context) => cleanUp.run(context) };
    }
    return (
      workflow?.steps.find((known) => known.key === key) ?? {
        key,
        retry: { delaysSeconds: [] },
        run: () => Promise.reject(new StepError("This version of the worker has no such step")),
      }
    );
  }

  /** Seconds until the next attempt is due, when a message arrived early. */
  #remainingWait(step: RunnableStep, delaysSeconds: readonly number[]): number {
    if (step.status !== "pending" || step.attempts === 0 || !step.finishedAt) return 0;
    const delay = delaysSeconds[step.attempts - 1] ?? 0;
    const waited = (this.clock.now().getTime() - step.finishedAt.getTime()) / 1000;
    // Less than a second early is close enough.
    return waited > delay - 1 ? 0 : Math.ceil(Math.min(delay, delay - waited));
  }

  async #sendAgain(jobId: string, delaySeconds: number): Promise<void> {
    await this.prisma.$transaction((tx) =>
      this.queue.send(tx, PROVISIONING_QUEUE, { jobId }, { delaySeconds }),
    );
  }
}

/** Never rejects, so a step that was given up cannot cause an unhandled error later. */
async function runStep(step: WorkflowStep, context: StepContext): Promise<StepResult> {
  try {
    return { ok: true, output: (await step.run(context)) ?? null };
  } catch (error) {
    return { ok: false, error };
  }
}

function outputsOf(job: RunnableJob): Record<string, StepOutput> {
  const done = job.steps.filter(({ status, output }) => status === "done" && output !== null);
  return Object.fromEntries(done.map(({ stepKey, output }) => [stepKey, output as StepOutput]));
}

function aborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}
