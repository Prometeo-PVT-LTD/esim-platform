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
import type { FormPurpose } from "../secrets/secret-names.js";
import { formSecretName } from "../worker-calls/worker-call.js";
import { WorkerCallClient, WorkerCallError } from "../worker-calls/worker-call-client.js";
import { nextUpdatedAt, TENANT_MESSAGES } from "./tenants.service.js";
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
  newerRequest: "Another request to replace this arrived later, so this one was not stored",
  conflict: "The secrets with this slug belong to another tenant, so nothing was replaced",
  notSetUp: "Secrets cannot be stored on this server yet. Nothing was replaced",
  notConfirmed:
    "It is not certain that this was stored. Send it again: until then the job cannot be resumed",
} as const;

/** One call to the worker of 10 seconds, and as long again behind another request. */
const TRANSACTION = { timeout: 30_000, maxWait: 10_000 };

type ReplacementAction = "yesim_connection.token.rotate" | "yesim_connection.cdr_access.update";

export type YesimAccessAuditEvent = (
  action: `${ReplacementAction}_${"requested" | "done"}`,
  tenantId: string,
  details: AuditDetails,
) => AuditEventInput;

const CONNECTION_COLUMNS = {
  cdrHost: true,
  sftpUsername: true,
  cdrSecretRef: true,
  sftpHostKeyFingerprint: true,
  tokenChangePendingAt: true,
  sftpLoginChangePendingAt: true,
} as const satisfies Prisma.YesimConnectionSelect;
type Connection = Prisma.YesimConnectionGetPayload<{ select: typeof CONNECTION_COLUMNS }>;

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
  readonly connection: Connection;
}

/** What differs between the two kinds. */
interface Replacement {
  readonly action: ReplacementAction;
  /** The column that is set until this replacement is finished. */
  readonly pending: "tokenChangePendingAt" | "sftpLoginChangePendingAt";
  readonly verifySteps: readonly string[];
  readonly purpose: FormPurpose;
  readonly value: string;
  /** What is saved once the worker has stored the secret under this name. */
  readonly changes: (before: Connection, name: string) => Prisma.YesimConnectionUpdateInput;
}

/**
 * Replaces the Yesim token or the SFTP login of a tenant whose create job is stopped. The
 * endpoints check the permissions. Two transactions, each with the job locked:
 *
 * 1. "requested": reset the steps that must check and use the new secret, and mark the
 *    connection. While the mark is there, the job cannot be resumed.
 * 2. "done": let the worker store the secret, save the rest and remove the mark.
 *
 * So after a crash the job never runs with a secret that does not fit the saved details. Sending
 * the same kind again finishes it.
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
    return this.#replace(tenantId, call, {
      action: "yesim_connection.token.rotate",
      pending: "tokenChangePendingAt",
      verifySteps: [VERIFY_YESIM_API_STEP, VERIFY_SFTP_STEP],
      purpose: "yesim-token",
      value: yesimToken,
      changes: () => ({}),
    });
  }

  async replaceSftpLogin(tenantId: string, form: SftpLoginForm, call: Call) {
    const { sftpHost, sftpUsername, sftpPassword, sftpKey, sftpHostKeyFingerprint } = form;
    return this.#replace(tenantId, call, {
      action: "yesim_connection.cdr_access.update",
      pending: "sftpLoginChangePendingAt",
      verifySteps: [VERIFY_SFTP_STEP],
      ...(sftpKey === undefined
        ? { purpose: "sftp-password", value: sftpPassword! }
        : { purpose: "sftp-key", value: sftpKey }),
      changes: (before, name) => ({
        cdrHost: sftpHost,
        sftpUsername,
        cdrSecretRef: name,
        sftpHostKeyFingerprint: sftpHostKeyFingerprint ?? before.sftpHostKeyFingerprint,
      }),
    });
  }

  async #replace(
    tenantId: string,
    call: Call,
    { action, pending, verifySteps, purpose, value, changes }: Replacement,
  ): Promise<{ provisioningJobId: string }> {
    if (!isUuid(tenantId)) throw notFound();
    if (!this.worker.isSetUp) throw unavailable(YESIM_ACCESS_MESSAGES.notSetUp);
    try {
      const mark = await this.prisma.$transaction(async (tx) => {
        const { slug, jobId, connection } = await this.#lockStopped(tx, tenantId);
        // Containers keep the old value of a secret, so they must be made again.
        const steps = [...verifySteps, DEPLOY_RUNTIME_STEP];
        const stepsReset = await new ProvisioningRepository(tx).resetStarted(jobId, steps);
        // The real time and always later than the one before, so each request has its own.
        const mark = nextUpdatedAt(connection[pending] ?? new Date(0), new Date());
        await tx.yesimConnection.update({ where: { tenantId }, data: { [pending]: mark } });
        const name = formSecretName(slug, purpose);
        const details = { jobId, name, stepsReset };
        await this.audit.append(tx, call.event(`${action}_requested`, tenantId, details));
        return mark;
      }, TRANSACTION);

      return await this.prisma.$transaction(async (tx) => {
        const { slug, jobId, connection } = await this.#lockStopped(tx, tenantId);
        // Only the newest request may store its secret, because only its mark is still there.
        // While a mark is there the job cannot be resumed, so the steps are still reset.
        if (connection[pending]?.getTime() !== mark.getTime()) {
          throw conflict(YESIM_ACCESS_MESSAGES.newerRequest);
        }
        // Before the audit row: the worker may have to write one of its own first.
        const { name, result, removed } = await this.worker.storeFormSecret(
          { tenantId, slug, purpose, value },
          call.requestId,
        );
        const data = { ...changes(connection, name), [pending]: null };
        const after = await tx.yesimConnection.update({
          where: { tenantId },
          data,
          select: CONNECTION_COLUMNS,
        });
        const views =
          purpose === "yesim-token"
            ? {}
            : { before: auditView(connection), after: auditView(after) };
        const details = { jobId, name, result, removed, ...views };
        await this.audit.append(tx, call.event(`${action}_done`, tenantId, details));
        return { provisioningJobId: jobId };
      }, TRANSACTION);
    } catch (error) {
      throw this.#answerFor(error, call.requestId);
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
        yesimConnection: { select: CONNECTION_COLUMNS },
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
function auditView(connection: Connection) {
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
