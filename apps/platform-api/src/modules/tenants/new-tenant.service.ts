import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { errorBody } from "../../core/http/error-body.js";
import { QueueUnavailableError } from "../../core/queue/queue-connection.js";
import { QueueSender } from "../../core/queue/queue-sender.js";
import { Prisma } from "../../generated/prisma/client.js";
import { type AuditEventInput, AuditWriter } from "../audit/audit-writer.js";
import type { AuditDetails } from "../audit/redact-details.js";
import type { StaffPrincipal } from "../auth/current-staff.js";
import { forbidden, mfaRequired } from "../permissions/access-errors.js";
import { authorize } from "../permissions/authorize.js";
import type { PermissionCode } from "../permissions/permission-codes.js";
import { copyPlanLimits, PlanNotFoundError, PlanRetiredError } from "../plans/copy-plan-limits.js";
import { ProvisioningService } from "../provisioning/provisioning.service.js";
import type { FormSecretResult } from "../worker-calls/worker-call.js";
import { WorkerCallClient, WorkerCallError } from "../worker-calls/worker-call-client.js";
import type { NewTenantForm } from "./new-tenant.schemas.js";
import { lockSlug } from "./slug-lock.js";
import { type TenantView, TenantsService } from "./tenants.service.js";

export const NEW_TENANT_MESSAGES = {
  noPlan: "There is no plan with this id",
  planRetired: "The plan is retired and cannot be chosen",
  slugTaken: "Another tenant already has this slug",
  secretConflict:
    "Secrets or containers with this slug still belong to another tenant, so nothing was created",
  notSetUp: "New tenants cannot be created on this server yet. Nothing was saved",
  queueDown: "The job queue cannot be reached, so no tenant was created. Try again later",
  workerDown: "The secrets could not be stored, so no tenant was created. Try again later",
  tooSlow: "This took too long, so no tenant was created. Try again later",
} as const;

/** Yesim's API. Part 2 calls it; the row keeps the address it was set up with. */
const YESIM_API_BASE_URL = "https://ocs-api.yesim.app:7443";

/** Two calls to the worker of 10 seconds each, and as long again behind another form. */
const TRANSACTION_TIMEOUT_MS = 60_000;
const CONNECTION_WAIT_MS = 10_000;

/** Makes the audit event, with the staff member and the request it came from. */
export type NewTenantAuditEvent = (
  action: "tenant.create" | "permission.denied",
  tenantId: string | null,
  details: AuditDetails,
) => AuditEventInput;

/**
 * Creates a tenant from the new-tenant form, with the job that sets it up. The caller has
 * checked tenant.create. The form also sets up the Yesim connection, so that permission is
 * checked here, and so is the internal plan's own.
 */
@Injectable()
export class NewTenantService {
  readonly #logger = new Logger("NewTenant");

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueSender,
    private readonly audit: AuditWriter,
    private readonly provisioning: ProvisioningService,
    private readonly worker: WorkerCallClient,
    private readonly tenants: TenantsService,
    @Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async create(
    form: NewTenantForm,
    staff: StaffPrincipal,
    requestId: string,
    event: NewTenantAuditEvent,
  ): Promise<{ tenant: TenantView; provisioningJobId: string }> {
    await this.#require("yesim_connection.create", staff, event);
    const allowInternalPlan = await this.#checkPlan(form.planId, staff, event);
    const baseDomain = this.config.TENANT_BASE_DOMAIN;
    if (!baseDomain || !this.worker.isSetUp || !this.provisioning.hasWorkflow("create")) {
      throw unavailable(NEW_TENANT_MESSAGES.notSetUp);
    }

    try {
      // Before anything is saved, so a queue that is down leaves nothing behind.
      await this.queue.ready();
      const tenantId = await this.#recordForm(form.slug, staff.userId);
      const provisioningJobId = await this.prisma.$transaction(
        (tx) =>
          this.#createIn(tx, {
            form,
            tenantId,
            staffId: staff.userId,
            requestId,
            event,
            allowInternalPlan,
            appDomain: `${form.slug}.${baseDomain}`,
          }),
        { timeout: TRANSACTION_TIMEOUT_MS, maxWait: CONNECTION_WAIT_MS },
      );
      return { tenant: await this.tenants.get(tenantId), provisioningJobId };
    } catch (error) {
      throw this.#answerFor(error, requestId);
    }
  }

  /** The access guard's check, for a permission the route itself does not declare. */
  async #require(
    permission: PermissionCode,
    staff: StaffPrincipal,
    event: NewTenantAuditEvent,
  ): Promise<void> {
    const now = this.clock.now();
    const decision = authorize(staff.permissions, permission, staff.mfaVerifiedAt, now);
    if (decision === "allowed") return;
    if (decision === "mfa_required") throw mfaRequired();
    await this.audit.appendAlone(
      event("permission.denied", null, { permission, method: "POST", route: "/tenants" }),
    );
    throw forbidden();
  }

  /** Refuses a plan this person may not choose. Returns true for the internal plan. */
  async #checkPlan(
    planId: string,
    staff: StaffPrincipal,
    event: NewTenantAuditEvent,
  ): Promise<boolean> {
    const plan = await this.prisma.subscriptionPlan.findUnique({
      where: { id: planId },
      select: { status: true, isInternal: true },
    });
    if (!plan) throw unknownPlan();
    if (!plan.isInternal) {
      if (plan.status === "retired") throw conflict(NEW_TENANT_MESSAGES.planRetired);
      return false;
    }
    await this.#require("plan.internal.assign", staff, event);
    return true;
  }

  /**
   * Saves the form on its own, before its secrets are stored: the clean-up of leftover secrets
   * needs this record if the rest fails. Returns the planned tenant id, a UUIDv7 like every
   * tenant's, because the list of tenants is sorted by it.
   */
  async #recordForm(slug: string, staffId: string): Promise<string> {
    const [row] = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO tenant_form_submission (tenant_id, slug, created_by)
      VALUES (uuidv7(), ${slug}, ${staffId}::uuid)
      RETURNING tenant_id::text AS id`;
    return row!.id;
  }

  async #createIn(
    tx: Prisma.TransactionClient,
    input: {
      readonly form: NewTenantForm;
      readonly tenantId: string;
      readonly staffId: string;
      readonly requestId: string;
      readonly event: NewTenantAuditEvent;
      readonly allowInternalPlan: boolean;
      readonly appDomain: string;
    },
  ): Promise<string> {
    const { form, tenantId, staffId, requestId, allowInternalPlan, appDomain } = input;
    const { name, slug, ownerName, ownerEmail, planId, sftpHost, sftpUsername } = form;

    await lockSlug(tx, slug);
    if (await tx.tenant.findFirst({ where: { slug, slugReleasedAt: null }, select: { id: true } }))
      throw conflict(NEW_TENANT_MESSAGES.slugTaken);

    // Before any audit row of this transaction: the worker may have to write one too, and only
    // one transaction at a time can.
    const [token, sftp] = await this.#storeSecrets(form, tenantId, requestId);

    const now = this.clock.now();
    await tx.tenant.create({
      data: { id: tenantId, name, slug, ownerName, ownerEmail, createdById: staffId },
      select: { id: true },
    });
    const plan = await copyPlanLimits(tx, { planId, tenantId, now, allowInternalPlan });
    await tx.tenantSubscription.create({
      data: {
        tenantId,
        planId,
        status: "active",
        priceOverride: plan.price,
        startsAt: now,
        createdById: staffId,
      },
    });
    await tx.tenantDeployment.create({ data: { tenantId, appDomain } });
    await tx.yesimConnection.create({
      data: {
        tenantId,
        apiBaseUrl: YESIM_API_BASE_URL,
        tokenSecretRef: token.name,
        cdrHost: sftpHost,
        cdrSecretRef: sftp.name,
        sftpUsername,
      },
    });
    await tx.tenantFormSubmission.update({ where: { tenantId }, data: { completedAt: now } });

    const jobId = await this.provisioning.createIn(tx, {
      tenantId,
      type: "create",
      staffId,
      requestId,
    });
    await this.audit.append(
      tx,
      input.event("tenant.create", tenantId, {
        after: { name, slug, ownerName, ownerEmail, appDomain, sftpHost, sftpUsername },
        plan: { id: plan.id, code: plan.code, isInternal: plan.isInternal },
        jobId,
        // Names and what was done with them, never a value.
        stored: [token, sftp].map(({ name, result }) => ({ name, result })),
      }),
    );
    return jobId;
  }

  async #storeSecrets(
    { slug, yesimToken, sftpPassword, sftpKey }: NewTenantForm,
    tenantId: string,
    requestId: string,
  ): Promise<readonly [token: FormSecretResult, sftp: FormSecretResult]> {
    const token = await this.worker.storeFormSecret(
      { tenantId, slug, purpose: "yesim-token", value: yesimToken },
      requestId,
    );
    const sftp = await this.worker.storeFormSecret(
      sftpKey === undefined
        ? { tenantId, slug, purpose: "sftp-password", value: sftpPassword! }
        : { tenantId, slug, purpose: "sftp-key", value: sftpKey },
      requestId,
    );
    return [token, sftp];
  }

  /** What staff are told. An error that is not expected here is passed on. */
  #answerFor(error: unknown, requestId: string): unknown {
    // The plan can change after it was checked.
    if (error instanceof PlanNotFoundError) return unknownPlan();
    if (error instanceof PlanRetiredError) return conflict(NEW_TENANT_MESSAGES.planRetired);
    if (error instanceof WorkerCallError) {
      this.#logger.error(`No tenant was created, request ${requestId}: ${error.message}`);
      return error.code === "worker_conflict"
        ? conflict(NEW_TENANT_MESSAGES.secretConflict)
        : unavailable(NEW_TENANT_MESSAGES.workerDown);
    }
    if (error instanceof QueueUnavailableError) {
      this.#logger.error(`No tenant was created, request ${requestId}: ${error.message}`);
      return unavailable(NEW_TENANT_MESSAGES.queueDown);
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      // The slug, or the address made from it. The lock normally finds this first.
      if (error.code === "P2002") return conflict(NEW_TENANT_MESSAGES.slugTaken);
      if (error.code === "P2028") {
        this.#logger.error(`No tenant was created, request ${requestId}: it took too long`);
        return unavailable(NEW_TENANT_MESSAGES.tooSlow);
      }
    }
    return error;
  }
}

function unknownPlan(): UnprocessableEntityException {
  return new UnprocessableEntityException(
    errorBody("invalid_input", "The request body is not valid", {
      problems: [{ path: "planId", message: NEW_TENANT_MESSAGES.noPlan }],
    }),
  );
}

function conflict(message: string): ConflictException {
  return new ConflictException(errorBody("conflict", message));
}

function unavailable(message: string): ServiceUnavailableException {
  return new ServiceUnavailableException(errorBody("unavailable", message));
}
