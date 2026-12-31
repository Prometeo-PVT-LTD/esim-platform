import type {
  Prisma,
  ProvisioningJobStatus,
  ProvisioningJobType,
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

  /** Gives a failed or waiting step fresh attempts. */
  async resetStep(jobId: string, stepKey: string): Promise<void> {
    await this.db.provisioningJobStep.update({
      where: {
        provisioningJobId_stepKey: { provisioningJobId: jobId, stepKey },
        status: { in: ["failed", "waiting_manual"] },
      },
      data: { status: "pending", attempts: 0, startedAt: null, finishedAt: null, error: null },
    });
  }

  async requestCancel(id: string, at: Date): Promise<void> {
    await this.db.provisioningJob.update({ where: { id }, data: { cancelRequestedAt: at } });
  }

  async findJob(id: string): Promise<JobView | null> {
    return this.db.provisioningJob.findUnique({ where: { id }, select: JOB_VIEW });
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
