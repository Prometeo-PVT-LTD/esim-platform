import {
  Prisma,
  type ProvisioningJobStatus,
  type ProvisioningJobType,
} from "../../generated/prisma/client.js";

/** A job as it is shown to staff. Outputs hold names and ids, and errors are safe texts. */
const JOB_VIEW = {
  id: true,
  tenantId: true,
  type: true,
  status: true,
  currentStep: true,
  requestedById: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  cancelRequestedAt: true,
  steps: {
    orderBy: { position: "asc" },
    select: {
      stepKey: true,
      position: true,
      status: true,
      attempts: true,
      startedAt: true,
      finishedAt: true,
      error: true,
      output: true,
    },
  },
} as const satisfies Prisma.ProvisioningJobSelect;

export type JobView = Prisma.ProvisioningJobGetPayload<{ select: typeof JOB_VIEW }>;

export interface NewJob {
  readonly tenantId: string;
  readonly type: ProvisioningJobType;
  readonly requestedById: string;
}

/** The state of a job that cannot change until the transaction ends. */
export interface LockedJob {
  readonly id: string;
  readonly tenantId: string;
  readonly status: ProvisioningJobStatus;
  readonly currentStep: string | null;
  readonly cancelRequestedAt: Date | null;
}

const NEVER_STARTED = {
  status: "pending",
  attempts: 0,
} as const satisfies Prisma.ProvisioningJobStepWhereInput;

const FRESH = {
  ...NEVER_STARTED,
  startedAt: null,
  finishedAt: null,
  error: null,
  output: Prisma.DbNull,
};

function startedOf(provisioningJobId: string, stepKeys: readonly string[]) {
  return { provisioningJobId, stepKey: { in: [...stepKeys] }, NOT: NEVER_STARTED };
}

/** Reads and writes provisioning_job and provisioning_job_step. */
export class ProvisioningRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  /** True if the tenant exists and was not deleted. */
  async tenantExists(tenantId: string): Promise<boolean> {
    const where = { id: tenantId, deletedAt: null };
    return (await this.db.tenant.findFirst({ where, select: { id: true } })) !== null;
  }

  /** True if there is such a tenant, deleted or not. */
  async tenantEverExisted(id: string): Promise<boolean> {
    return (await this.db.tenant.findUnique({ where: { id }, select: { id: true } })) !== null;
  }

  /** Adds a queued job and returns its id. */
  async insertJob(job: NewJob): Promise<string> {
    const { id } = await this.db.provisioningJob.create({ data: job, select: { id: true } });
    return id;
  }

  async insertSteps(jobId: string, stepKeys: readonly string[]): Promise<void> {
    await this.db.provisioningJobStep.createMany({
      data: stepKeys.map((stepKey, index) => ({
        provisioningJobId: jobId,
        stepKey,
        position: index + 1,
      })),
    });
  }

  /**
   * Reads a job and makes every other change to it wait until the transaction ends. Lock the
   * job before changing its steps, so two transactions never wait for each other.
   */
  async lockJob(id: string): Promise<LockedJob | null> {
    const [job] = await this.db.$queryRaw<LockedJob[]>`
      SELECT id::text, tenant_id::text AS "tenantId", status::text,
             current_step AS "currentStep", cancel_requested_at AS "cancelRequestedAt"
      FROM provisioning_job WHERE id = ${id}::uuid FOR UPDATE`;
    return job ?? null;
  }

  /** Puts a stopped job back in the queue. */
  async requeueJob(id: string): Promise<void> {
    await this.db.provisioningJob.update({
      where: { id },
      data: { status: "queued", finishedAt: null },
    });
  }

  /**
   * Gives a failed or waiting step fresh attempts. False if it is in another state. A step that
   * was reset already, by a new token or SFTP login, is fine as it is.
   */
  async resetStep(jobId: string, stepKey: string): Promise<boolean> {
    const { count } = await this.db.provisioningJobStep.updateMany({
      where: {
        provisioningJobId: jobId,
        stepKey,
        OR: [{ status: { in: ["failed", "waiting_manual"] } }, NEVER_STARTED],
      },
      data: FRESH,
    });
    return count === 1;
  }

  /**
   * Makes these steps run again, whatever their result was, if they had started. Returns the
   * ones it changed, in the job's order. Lock the job first, and only when it is stopped.
   */
  async resetStarted(jobId: string, stepKeys: readonly string[]): Promise<string[]> {
    const where = startedOf(jobId, stepKeys);
    const steps = await this.db.provisioningJobStep.findMany({
      where,
      orderBy: { position: "asc" },
      select: { stepKey: true },
    });
    await this.db.provisioningJobStep.updateMany({ where, data: FRESH });
    return steps.map((step) => step.stepKey);
  }

  /** Which replacements of the tenant's Yesim token and SFTP login are not finished. */
  async unfinishedReplacements(tenantId: string): Promise<{ token: boolean; sftpLogin: boolean }> {
    const row = await this.db.yesimConnection.findUnique({
      where: { tenantId },
      select: { tokenChangePendingAt: true, sftpLoginChangePendingAt: true },
    });
    return {
      token: Boolean(row?.tokenChangePendingAt),
      sftpLogin: Boolean(row?.sftpLoginChangePendingAt),
    };
  }

  async requestCancel(id: string, at: Date): Promise<void> {
    await this.db.provisioningJob.update({ where: { id }, data: { cancelRequestedAt: at } });
  }

  async findJob(id: string): Promise<JobView | null> {
    return this.db.provisioningJob.findUnique({ where: { id }, select: JOB_VIEW });
  }

  /** The tenant's newest job of this type. */
  async newestJobId(tenantId: string, type: ProvisioningJobType): Promise<string | null> {
    const job = await this.db.provisioningJob.findFirst({
      where: { tenantId, type },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    });
    return job?.id ?? null;
  }

  /** The tenant's jobs, newest first. */
  async newestJobs(tenantId: string, limit: number): Promise<JobView[]> {
    return this.db.provisioningJob.findMany({
      where: { tenantId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      select: JOB_VIEW,
    });
  }
}
