import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { errorBody } from "../../core/http/error-body.js";
import { QueueUnavailableError } from "../../core/queue/queue-connection.js";
import { QueueSender } from "../../core/queue/queue-sender.js";
import { TENANT_LIMITS_QUEUE } from "../../core/queue/queues.js";
import { isUuid } from "../../core/uuid.js";
import type { Prisma, TenantLimit } from "../../generated/prisma/client.js";
import { type AuditEventInput, AuditWriter } from "../audit/audit-writer.js";
import { changedValues } from "../audit/changed-values.js";
import type { AuditDetails } from "../audit/redact-details.js";
import {
  type TenantDetails,
  type TenantRow,
  TenantsRepository,
  type UsageRow,
} from "./tenants.repository.js";
import type { TenantLimitsUpdate, TenantListQuery, TenantUpdate } from "./tenants.schemas.js";

export const TENANT_MESSAGES = {
  notFound: "There is no tenant with this id",
  closed: "A cancelled or deleted tenant cannot be changed",
  noLimits: "The tenant has no limits yet",
  notRunning: "Only an active or trial tenant can be suspended",
  notSuspended: "Only a suspended tenant can be resumed",
  queueDown: "The change could not be queued, so nothing was saved. Try again later",
} as const;

/** Text staff can write anything in. The audit log only says that it changed. */
const FREE_TEXT = ["notes"] as const satisfies (keyof TenantUpdate)[];

export type TenantAuditAction =
  "tenant.update" | "limit.update" | "tenant.suspend" | "tenant.resume";

/** Makes the audit event of a change, with the staff member and the request it came from. */
export type TenantAuditEvent = (
  action: TenantAuditAction,
  tenantId: string,
  details: AuditDetails,
) => AuditEventInput;

function viewOf(row: TenantRow, usage: UsageRow | undefined) {
  const { subscriptions, limit, ...tenant } = row;
  const [current] = subscriptions;
  return {
    ...tenant,
    plan: current ? { ...current.plan, subscriptionStatus: current.status } : null,
    // Without confirmedUpdatedAt, which syncStatus says in words.
    limits: limit && {
      maxSubResellers: limit.maxSubResellers,
      maxEsims: limit.maxEsims,
      maxUsers: limit.maxUsers,
      maxPackageTemplates: limit.maxPackageTemplates,
      maxStorageGb: limit.maxStorageGb,
      customBranding: limit.customBranding,
      customDomain: limit.customDomain,
      apiAccess: limit.apiAccess,
      isCustom: limit.isCustom,
      updatedAt: limit.updatedAt,
    },
    syncStatus: syncStatusOf(row),
    usage: usage
      ? {
          takenAt: usage.takenAt,
          subResellerCount: usage.subResellerCount,
          agentCount: usage.agentCount,
          esimCount: usage.esimCount,
          userCount: usage.userCount,
          storageGb: usage.storageGb,
        }
      : null,
  };
}

function syncStatusOf({ status, deletedAt, deployment, limit }: TenantRow) {
  const isLive = Boolean(deployment?.provisionedAt);
  if (!isLive || !limit || isClosed({ status, deletedAt })) return null;
  // JavaScript dates have whole milliseconds, which is also what the tenant is sent.
  return limit.updatedAt.getTime() === limit.confirmedUpdatedAt?.getTime() ? "in_sync" : "waiting";
}

function isClosed({ status, deletedAt }: Pick<TenantDetails, "status" | "deletedAt">): boolean {
  return status === "cancelled" || status === "deleted" || deletedAt !== null;
}

/**
 * The next tenant_limit.updated_at. The tenant ignores a value that is not newer, so it is
 * always later than the old one, even if this machine's clock is behind.
 */
export function nextUpdatedAt(old: Date, now: Date): Date {
  return new Date(Math.max(now.getTime(), old.getTime() + 1));
}

/** A tenant as the API shows it. */
export type TenantView = ReturnType<typeof viewOf>;

/**
 * Lists and changes tenants. It does not check permissions: the endpoints do that first.
 */
@Injectable()
export class TenantsService {
  readonly #logger = new Logger("Tenants");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
    private readonly queue: QueueSender,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** One page of tenants, newest first. New tenants do not move the pages that follow. */
  async list(query: TenantListQuery): Promise<{
    tenants: TenantView[];
    nextCursor: string | null;
  }> {
    const { limit, ...filter } = query;
    const tenants = new TenantsRepository(this.prisma);
    // One more than asked for, to know if there is a next page.
    const rows = await tenants.list(filter, limit + 1);
    const page = rows.slice(0, limit);
    const usage = await tenants.latestUsage(page.map((row) => row.id));
    const usageOf = new Map(usage.map((row) => [row.tenantId, row]));
    return {
      tenants: page.map((row) => viewOf(row, usageOf.get(row.id))),
      nextCursor: rows.length > limit ? page.at(-1)!.id : null,
    };
  }

  /** Also finds a cancelled or deleted tenant. */
  async get(id: string): Promise<TenantView> {
    const tenants = new TenantsRepository(this.prisma);
    const row = found(isUuid(id) ? await tenants.find(id) : null);
    const [usage] = await tenants.latestUsage([row.id]);
    return viewOf(row, usage);
  }

  /** Changes only the given details. When nothing is different, nothing is saved. */
  async update(id: string, input: TenantUpdate, event: TenantAuditEvent): Promise<TenantView> {
    return this.change(id, async (tx, tenants, tenant) => {
      const names = (Object.keys(input) as (keyof TenantUpdate)[]).filter(
        (name) => input[name] !== undefined && input[name] !== tenant[name],
      );
      if (names.length === 0) return;

      const changes = Object.fromEntries(names.map((name) => [name, input[name]]));
      const updated = await tenants.update(tenant.id, changes);
      await this.audit.append(
        tx,
        event("tenant.update", tenant.id, changedValues(names, FREE_TEXT, tenant, updated)),
      );
    });
  }

  /**
   * Changes only the given limits and marks them as a custom deal. When nothing is different,
   * nothing is saved or sent.
   */
  async updateLimits(
    id: string,
    input: TenantLimitsUpdate,
    staffId: string,
    event: TenantAuditEvent,
  ): Promise<TenantView> {
    return this.changeAndSend(id, async (tx, tenants, tenant, limits) => {
      const names = (Object.keys(input) as (keyof TenantLimitsUpdate)[]).filter(
        (name) => input[name] !== undefined && input[name] !== limits[name],
      );
      if (names.length === 0) return;

      const pick = (from: TenantLimitsUpdate) =>
        Object.fromEntries(names.map((name) => [name, from[name]]));
      const platformUpdatedAt = nextUpdatedAt(limits.updatedAt, this.clock.now());
      const updated = await tenants.updateLimits(
        tenant.id,
        pick(input),
        platformUpdatedAt,
        staffId,
      );
      await this.sendLimits(tx, tenant.id);
      await this.audit.append(
        tx,
        event("limit.update", tenant.id, {
          before: { ...pick(limits), isCustom: limits.isCustom },
          after: { ...pick(updated), isCustom: updated.isCustom },
          platformUpdatedAt,
        }),
      );
    });
  }

  /** Locks every user of the tenant out of sign-in and new sales. Only from active or trial. */
  async suspend(id: string, event: TenantAuditEvent): Promise<TenantView> {
    return this.changeAndSend(id, async (tx, tenants, tenant, limits) => {
      if (tenant.status !== "active" && tenant.status !== "trial") {
        throw conflict(TENANT_MESSAGES.notRunning);
      }
      await this.setStatus(tx, tenants, tenant, limits, "suspended", event);
    });
  }

  /** Back to trial if the current subscription is a trial, otherwise to active. */
  async resume(id: string, event: TenantAuditEvent): Promise<TenantView> {
    return this.changeAndSend(id, async (tx, tenants, tenant, limits) => {
      if (tenant.status !== "suspended") throw conflict(TENANT_MESSAGES.notSuspended);
      const status = (await tenants.isOnTrial(tenant.id)) ? "trial" : "active";
      await this.setStatus(tx, tenants, tenant, limits, status, event);
    });
  }

  private async setStatus(
    tx: Prisma.TransactionClient,
    tenants: TenantsRepository,
    tenant: TenantDetails,
    limits: TenantLimit,
    status: "suspended" | "trial" | "active",
    event: TenantAuditEvent,
  ): Promise<void> {
    const platformUpdatedAt = nextUpdatedAt(limits.updatedAt, this.clock.now());
    await tenants.setStatus(tenant.id, status);
    await tenants.moveLimitsTime(tenant.id, platformUpdatedAt);
    await this.sendLimits(tx, tenant.id);
    await this.audit.append(
      tx,
      event(status === "suspended" ? "tenant.suspend" : "tenant.resume", tenant.id, {
        before: { status: tenant.status },
        after: { status },
        platformUpdatedAt,
      }),
    );
  }

  /** Asks the worker to send the newest limits and status, once the change is committed. */
  private async sendLimits(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    await this.queue.send(tx, TENANT_LIMITS_QUEUE, { tenantId }, { key: tenantId });
  }

  /** A change the tenant must hear about: its limits are locked too, and the queue is ready. */
  private async changeAndSend(
    id: string,
    work: (
      tx: Prisma.TransactionClient,
      tenants: TenantsRepository,
      tenant: TenantDetails,
      limits: TenantLimit,
    ) => Promise<void>,
  ): Promise<TenantView> {
    try {
      // First, so a queue that cannot be reached never keeps a transaction open.
      await this.queue.ready();
      return await this.change(id, async (tx, tenants, tenant) => {
        const limits = await tenants.limitsForChange(tenant.id);
        if (!limits) throw conflict(TENANT_MESSAGES.noLimits);
        await work(tx, tenants, tenant, limits);
      });
    } catch (error) {
      if (!(error instanceof QueueUnavailableError)) throw error;
      this.#logger.error(error.message);
      throw new ServiceUnavailableException(errorBody("unavailable", TENANT_MESSAGES.queueDown));
    }
  }

  /**
   * Runs a change in one transaction, with the tenant locked and not cancelled or deleted.
   * Returns the tenant as it is after the commit.
   */
  private async change(
    id: string,
    work: (
      tx: Prisma.TransactionClient,
      tenants: TenantsRepository,
      tenant: TenantDetails,
    ) => Promise<void>,
  ): Promise<TenantView> {
    if (!isUuid(id)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      const tenants = new TenantsRepository(tx);
      const tenant = found(await tenants.findForChange(id));
      if (isClosed(tenant)) throw conflict(TENANT_MESSAGES.closed);
      await work(tx, tenants, tenant);
    });
    return this.get(id);
  }
}

function found<T>(tenant: T | null): T {
  if (!tenant) throw notFound();
  return tenant;
}

function notFound(): NotFoundException {
  return new NotFoundException(errorBody("not_found", TENANT_MESSAGES.notFound));
}

function conflict(message: string): ConflictException {
  return new ConflictException(errorBody("conflict", message));
}
