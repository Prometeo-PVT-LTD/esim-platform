import { Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "../../core/database/prisma.service.js";
import { QueueSender } from "../../core/queue/queue-sender.js";
import { PROVISIONING_QUEUE } from "../../core/queue/queues.js";
import { isUuid } from "../../core/uuid.js";
import { Prisma, type ProvisioningJobType } from "../../generated/prisma/client.js";
import { AuditWriter } from "../audit/audit-writer.js";
import {
  ActiveJobExistsError,
  JobNotFoundError,
  JobStateError,
  TenantNotFoundError,
  WorkflowNotBuiltError,
} from "./provisioning-errors.js";
import {
  type JobView,
  type LockedJob,
  type NewJob,
  ProvisioningRepository,
} from "./provisioning.repository.js";
import { checkWorkflowSteps, WORKFLOW_STEPS, type WorkflowSteps } from "./workflow-steps.js";

/**
 * Longer than the default of 5 seconds: while a new token or SFTP login is stored, the job is
 * locked until the worker has answered.
 */
const CHANGE_TRANSACTION = { timeout: 60_000, maxWait: 10_000 };

export interface CreateJobInput {
  readonly tenantId: string;
  readonly type: ProvisioningJobType;
  /** The staff member who asked for it. */
  readonly staffId: string;
  readonly requestId: string | null;
}

export interface ChangeJobInput {
  readonly jobId: string;
  /** The staff member who asked for it. */
  readonly staffId: string;
  readonly requestId: string | null;
}

/**
 * Creates, resumes, cancels and shows provisioning jobs. The worker runs them. It does not check permissions:
 * an endpoint that uses it must do that first.
 */
@Injectable()
export class ProvisioningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueSender,
    private readonly audit: AuditWriter,
    @Inject(WORKFLOW_STEPS) private readonly workflows: WorkflowSteps,
  ) {
    checkWorkflowSteps(workflows);
  }

  /** Whether jobs of this type can be created. */
  hasWorkflow(type: ProvisioningJobType): boolean {
    return this.workflows[type] !== undefined;
  }

  /** Creates a job for an existing tenant and returns its id. */
  async create(input: CreateJobInput): Promise<string> {
    // First, so a queue that cannot be reached never keeps a transaction open.
    await this.queue.ready();
    return this.prisma.$transaction((tx) => this.createIn(tx, input));
  }

  /**
   * Creates a job inside the caller's transaction, for a change that must be saved together
   * with it, such as a new tenant. The job, its steps, the message for the worker and the
   * audit event are saved together or not at all. Call it last, and let its errors undo the
   * transaction.
   */
  async createIn(tx: Prisma.TransactionClient, input: CreateJobInput): Promise<string> {
    const { tenantId, type, staffId, requestId } = input;
    const steps = this.workflows[type];
    if (!steps) throw new WorkflowNotBuiltError(type);

    const jobs = new ProvisioningRepository(tx);
    if (!isUuid(tenantId) || !(await jobs.tenantExists(tenantId))) throw new TenantNotFoundError();
    const job: NewJob = { tenantId, type, requestedById: staffId };
    const jobId = await oneActiveJob(() => jobs.insertJob(job));
    await jobs.insertSteps(jobId, steps);
    await this.queue.send(tx, PROVISIONING_QUEUE, { jobId });
    await this.audit.append(tx, {
      actor: { type: "staff", userId: staffId },
      tenantId,
      action: "provisioning.start",
      requestId,
      details: { jobId, type },
    });
    return jobId;
  }

  /**
   * Continues a job that failed or waits for a person, at the step where it stopped and with
   * fresh attempts. If its clean-up had failed, the clean-up is tried again.
   */
  async resume(input: ChangeJobInput): Promise<void> {
    await this.#change(input, "provisioning.resume", async (jobs, job) => {
      if ((job.status !== "failed" && job.status !== "waiting_manual") || !job.currentStep) {
        throw new JobStateError(whyNotResumed(job));
      }
      // Not when it is being cancelled: only resume can try a failed clean-up again, and the
      // clean-up does not use these secrets.
      if (!job.cancelRequestedAt) {
        const unfinished = unfinishedText(await jobs.unfinishedReplacements(job.tenantId));
        if (unfinished) throw new JobStateError(unfinished);
      }
      await oneActiveJob(() => jobs.requeueJob(job.id));
      if (!(await jobs.resetStep(job.id, job.currentStep))) {
        throw new JobStateError("This job cannot be resumed. It can only be cancelled");
      }
      return true;
    });
  }

  /**
   * Asks to cancel a job that has not succeeded. The worker stops after the current step,
   * runs the workflow's clean-up and then sets the job to cancelled. Asking again while that
   * is going on changes nothing.
   */
  async cancel(input: ChangeJobInput): Promise<void> {
    await this.#change(input, "provisioning.cancel", async (jobs, job) => {
      if (job.status === "succeeded" || job.status === "cancelled") {
        throw new JobStateError(finishedText(job.status));
      }
      const stopped = job.status === "failed" || job.status === "waiting_manual";
      if (job.cancelRequestedAt) {
        if (!stopped) return false;
        throw new JobStateError("The clean-up of this job failed. Resume the job to try it again");
      }
      // Active again, so the clean-up can never run next to another job of the tenant.
      if (stopped) await oneActiveJob(() => jobs.requeueJob(job.id));
      await jobs.requestCancel(job.id, new Date());
      return true;
    });
  }

  /**
   * Changes a job, tells the worker and records who asked, together or not at all. Nothing
   * is sent or recorded if the change returns false.
   */
  async #change(
    { jobId, staffId, requestId }: ChangeJobInput,
    action: string,
    change: (jobs: ProvisioningRepository, job: LockedJob) => Promise<boolean>,
  ): Promise<void> {
    if (!isUuid(jobId)) throw new JobNotFoundError();
    await this.queue.ready();
    await this.prisma.$transaction(async (tx) => {
      const jobs = new ProvisioningRepository(tx);
      const job = await jobs.lockJob(jobId);
      if (!job) throw new JobNotFoundError();
      if (!(await change(jobs, job))) return;
      await this.queue.send(tx, PROVISIONING_QUEUE, { jobId: job.id });
      await this.audit.append(tx, {
        actor: { type: "staff", userId: staffId },
        tenantId: job.tenantId,
        action,
        requestId,
        details: { jobId: job.id, status: job.status, step: job.currentStep },
      });
    }, CHANGE_TRANSACTION);
  }

  /** One job with its steps in order. */
  async get(jobId: string): Promise<JobView> {
    const job = isUuid(jobId) ? await new ProvisioningRepository(this.prisma).findJob(jobId) : null;
    if (!job) throw new JobNotFoundError();
    return job;
  }

  /** The tenant's newest jobs, newest first. Also for a deleted tenant. */
  async listForTenant(tenantId: string, limit: number): Promise<JobView[]> {
    const jobs = new ProvisioningRepository(this.prisma);
    if (!isUuid(tenantId) || !(await jobs.tenantEverExisted(tenantId))) {
      throw new TenantNotFoundError();
    }
    return jobs.newestJobs(tenantId, limit);
  }
}

function finishedText(status: "succeeded" | "cancelled"): string {
  const what = status === "succeeded" ? "has succeeded" : "was cancelled";
  return `This job ${what}, so it can no longer be resumed or cancelled`;
}

function unfinishedText({ token, sftpLogin }: { token: boolean; sftpLogin: boolean }) {
  const kinds = [token && "the Yesim token", sftpLogin && "the SFTP login"].filter(Boolean);
  if (kinds.length === 0) return null;
  return `A login replacement is unfinished; send it again: ${kinds.join(" and ")}`;
}

function whyNotResumed({ status, cancelRequestedAt }: LockedJob): string {
  if (status === "succeeded" || status === "cancelled") return finishedText(status);
  if (cancelRequestedAt) return "This job is being cancelled. Wait until that has finished";
  return "Only a job that failed or waits for a person can be resumed. This one is not finished: wait for it, or cancel it";
}

/** The database decides, so two requests at the same time cannot both succeed. */
async function oneActiveJob<T>(makeActive: () => Promise<T>): Promise<T> {
  try {
    return await makeActive();
  } catch (error) {
    // The only unique rule that making a job active can break is provisioning_job_one_active_key.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ActiveJobExistsError();
    }
    throw error;
  }
}
