import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { PrismaService } from "../../core/database/prisma.service.js";
import { errorBody } from "../../core/http/error-body.js";
import { isUuid } from "../../core/uuid.js";
import { Prisma } from "../../generated/prisma/client.js";
import { type AuditEventInput, AuditWriter } from "../audit/audit-writer.js";
import type { AuditDetails } from "../audit/redact-details.js";
import { ProvisioningRepository } from "../provisioning/provisioning.repository.js";
import {
  DEPLOY_RUNTIME_STEP,
  VERIFY_SFTP_STEP,
  VERIFY_YESIM_API_STEP,
} from "../provisioning/workflow-steps.js";
import { WorkerCallClient, WorkerCallError } from "../worker-calls/worker-call-client.js";
import { TENANT_MESSAGES } from "./tenants.service.js";
import type { SftpLoginForm, YesimTokenForm } from "./yesim-access.schemas.js";

export const YESIM_ACCESS_MESSAGES = {
  noJob: "This tenant has no job that sets it up, so there is nothing to replace",
  live: "The tenant is already live. Its token and SFTP login cannot be replaced yet",
  goLiveRequested:
    "Go-live was already requested, so the tenant may be live. Resume the job or cancel it",
  cancelRequested:
    "The job that sets up this tenant is being cancelled, so nothing can be replaced",
  notStopped:
    "The job that sets up this tenant is not stopped. Wait until it has failed or waits for a person",
  resumed:
    "The job was resumed in the meantime, so nothing was replaced. Wait until it stops again",
  conflict: "The secrets with this slug belong to another tenant, so nothing was replaced",
  notSetUp: "Secrets cannot be stored on this server yet. Nothing was replaced",
  notConfirmed: "It is not certain that this was stored. Send it again before you resume the job",
} as const;

/** One call to the worker of 10 seconds, and as long again behind another request. */
const TRANSACTION = { timeout: 30_000, maxWait: 10_000 };

export type YesimAccessAuditEvent = (
  action: "yesim_connection.token.rotate" | "yesim_connection.cdr_access.update",
  tenantId: string,
  details: AuditDetails,
) => AuditEventInput;

/** The request that asked for it. */
interface Call {
  readonly requestId: string;
  readonly event: YesimAccessAuditEvent;
}

/** A tenant whose job is stopped and locked until the transaction ends. */
interface StoppedTenant {
  readonly id: string;
  readonly slug: string;
  readonly jobId: string;
  readonly connection: {
    readonly cdrHost: string | null;
    readonly sftpUsername: string | null;
    readonly cdrSecretRef: string | null;
    readonly sftpHostKeyFingerprint: string | null;
  };
}

/**
 * Replaces the Yesim token or the SFTP login of a tenant whose create job is stopped. The
 * endpoints check the permissions. Two transactions, each with the job locked:
 *
 * 1. Reset the steps that must check and use the new secret.
 * 2. Let the worker store the secret, then save the rest and the audit row.
 *
 * So a crash can cause an extra check, but a new secret is never used without its check.
 */
@Injectable()
export class YesimAccessService {
  readonly #logger = new Logger("YesimAccess");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
    private readonly worker: WorkerCallClient,
  ) {}

  async replaceToken(tenantId: string, { yesimToken }: YesimTokenForm, call: Call) {
    const steps = [VERIFY_YESIM_API_STEP, VERIFY_SFTP_STEP];
    return this.#replace(tenantId, steps, call, async (_tx, tenant, stepsReset) => {
      const { name, result } = await this.worker.storeFormSecret(
        { tenantId: tenant.id, slug: tenant.slug, purpose: "yesim-token", value: yesimToken },
        call.requestId,
      );
      return call.event("yesim_connection.token.rotate", tenant.id, {
        jobId: tenant.jobId,
        stepsReset,
        stored: { name, result },
      });
    });
  }

  async replaceSftpLogin(tenantId: string, form: SftpLoginForm, call: Call) {
    const { sftpHost, sftpUsername, sftpPassword, sftpKey, sftpHostKeyFingerprint } = form;
    return this.#replace(tenantId, [VERIFY_SFTP_STEP], call, async (tx, tenant, stepsReset) => {
      const { id, slug, jobId, connection } = tenant;
      const { name, result, removed } = await this.worker.storeFormSecret(
        sftpKey === undefined
          ? { tenantId: id, slug, purpose: "sftp-password", value: sftpPassword! }
          : { tenantId: id, slug, purpose: "sftp-key", value: sftpKey },
        call.requestId,
      );
      const after = {
        cdrHost: sftpHost,
        sftpUsername,
        cdrSecretRef: name,
        sftpHostKeyFingerprint: sftpHostKeyFingerprint ?? connection.sftpHostKeyFingerprint,
      };
      await tx.yesimConnection.update({ where: { tenantId: id }, data: after });
      return call.event("yesim_connection.cdr_access.update", id, {
        jobId,
        stepsReset,
        before: auditView(connection),
        after: auditView(after),
        stored: { name, result, removed },
      });
    });
  }

  async #replace(
    tenantId: string,
    verifySteps: readonly string[],
    { requestId }: Call,
    store: (
      tx: Prisma.TransactionClient,
      tenant: StoppedTenant,
      stepsReset: string[],
    ) => Promise<AuditEventInput>,
  ): Promise<{ provisioningJobId: string }> {
    if (!isUuid(tenantId)) throw notFound();
    if (!this.worker.isSetUp) throw unavailable(YESIM_ACCESS_MESSAGES.notSetUp);
    // Containers keep the old value of a secret, so they must be made again.
    const steps = [...verifySteps, DEPLOY_RUNTIME_STEP];
    try {
      const stepsReset = await this.prisma.$transaction(async (tx) => {
        const { jobId } = await this.#lockStopped(tx, tenantId);
        return new ProvisioningRepository(tx).resetStarted(jobId, steps);
      }, TRANSACTION);

      return await this.prisma.$transaction(async (tx) => {
        const tenant = await this.#lockStopped(tx, tenantId);
        // It ran and stopped again: these steps may have checked the old secret.
        if (await new ProvisioningRepository(tx).anyStarted(tenant.jobId, steps)) {
          throw conflict(YESIM_ACCESS_MESSAGES.resumed);
        }
        // The audit row comes last: the worker may have to write one of its own first.
        await this.audit.append(tx, await store(tx, tenant, stepsReset));
        return { provisioningJobId: tenant.jobId };
      }, TRANSACTION);
    } catch (error) {
      throw this.#answerFor(error, requestId);
    }
  }

  /** Locks the job first, so nothing about it can change, then checks everything. */
  async #lockStopped(tx: Prisma.TransactionClient, tenantId: string): Promise<StoppedTenant> {
    const jobs = new ProvisioningRepository(tx);
    const newest = await jobs.newestJobId(tenantId, "create");
    const job = newest ? await jobs.lockJob(newest) : null;
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        slug: true,
        status: true,
        deletedAt: true,
        deployment: { select: { provisionedAt: true, goLiveRequestedAt: true } },
        yesimConnection: {
          select: {
            cdrHost: true,
            sftpUsername: true,
            cdrSecretRef: true,
            sftpHostKeyFingerprint: true,
          },
        },
      },
    });
    if (!tenant) throw notFound();
    const { id, slug, status, deletedAt, deployment, yesimConnection: connection } = tenant;
    if (status === "cancelled" || status === "deleted" || deletedAt) {
      throw conflict(TENANT_MESSAGES.closed);
    }
    if (status !== "provisioning" || deployment?.provisionedAt) {
      throw conflict(YESIM_ACCESS_MESSAGES.live);
    }
    if (!job || !deployment || !connection) throw conflict(YESIM_ACCESS_MESSAGES.noJob);
    if (job.cancelRequestedAt) throw conflict(YESIM_ACCESS_MESSAGES.cancelRequested);
    if (job.status !== "failed" && job.status !== "waiting_manual") {
      throw conflict(YESIM_ACCESS_MESSAGES.notStopped);
    }
    if (deployment.goLiveRequestedAt) throw conflict(YESIM_ACCESS_MESSAGES.goLiveRequested);
    return { id, slug, jobId: job.id, connection };
  }

  /** What staff are told. An error that is not expected here is passed on. */
  #answerFor(error: unknown, requestId: string): unknown {
    if (error instanceof WorkerCallError) {
      this.#logger.error(`Nothing was replaced, request ${requestId}: ${error.message}`);
      return error.code === "worker_conflict"
        ? conflict(YESIM_ACCESS_MESSAGES.conflict)
        : unavailable(YESIM_ACCESS_MESSAGES.notConfirmed);
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028") {
      this.#logger.error(`Nothing was replaced, request ${requestId}: it took too long`);
      return unavailable(YESIM_ACCESS_MESSAGES.notConfirmed);
    }
    return error;
  }
}

/** The audit log hides every field with "key" or "secret" in its name, so these have others. */
function auditView(connection: StoppedTenant["connection"]) {
  return {
    sftpHost: connection.cdrHost,
    sftpUsername: connection.sftpUsername,
    login: connection.cdrSecretRef,
    hostFingerprint: connection.sftpHostKeyFingerprint,
  };
}

function notFound(): NotFoundException {
  return new NotFoundException(errorBody("not_found", TENANT_MESSAGES.notFound));
}

function conflict(message: string): ConflictException {
  return new ConflictException(errorBody("conflict", message));
}

function unavailable(message: string): ServiceUnavailableException {
  return new ServiceUnavailableException(errorBody("unavailable", message));
}
