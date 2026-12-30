import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { PrismaService } from "../../../core/database/prisma.service.js";
import type { AuditWriter } from "../../audit/audit-writer.js";
import { TenantSecretError } from "../../secrets/podman-secret-store.js";
import { TenantRef } from "../../secrets/tenant-ref.js";
import { LimitsPushRepository, type PushRow, REFUSED_ACTION } from "./limits-push.repository.js";
import { TenantApiClient, TenantApiError } from "./tenant-api-client.js";

/** Why sending again will not help until somebody fixes something. */
interface Refusal {
  readonly reason: string;
  readonly status: number | null;
}

/**
 * Sends a tenant's newest limits and status to the tenant (PUT /internal/v1/limits). The
 * queue runs one at a time per tenant.
 */
export class LimitsPush {
  readonly #logger = new Logger("TenantLimits");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: Pick<AuditWriter, "append">,
    private readonly client: Pick<TenantApiClient, "call">,
  ) {}

  /**
   * Does nothing when the tenant has already confirmed the newest values, so an extra message
   * does no harm. Throws when trying again later can help; the queue then does that.
   */
  async run(tenantId: string, signal?: AbortSignal): Promise<void> {
    const row = await new LimitsPushRepository(this.prisma).waiting(tenantId);
    if (!row) return;
    const requestId = randomUUID();
    const refusal = await this.#send(tenantId, row, requestId, signal);
    if (refusal) await this.#saveRefusal(tenantId, row.updatedAt, requestId, refusal);
    else await this.#saveConfirmed(tenantId, row.updatedAt, requestId);
  }

  /** Null when the tenant now has exactly these values. */
  async #send(
    tenantId: string,
    row: PushRow,
    requestId: string,
    signal: AbortSignal | undefined,
  ): Promise<Refusal | null> {
    const platformUpdatedAt = row.updatedAt.toISOString();
    const suspended = row.status === "suspended";
    try {
      const answer = await this.client.call(
        TenantRef.of(tenantId, row.slug),
        "limits",
        {
          maxSubResellers: row.maxSubResellers,
          maxEsims: row.maxEsims,
          maxUsers: row.maxUsers,
          maxPackageTemplates: row.maxPackageTemplates,
          customBranding: row.customBranding,
          customDomain: row.customDomain,
          apiAccess: row.apiAccess,
          platformUpdatedAt,
          suspended,
        },
        { requestId, ...(signal && { signal }) },
      );
      // The tenant also answers 200 when it ignored the call because it has newer values, for
      // example after the platform's database was restored from a backup.
      if (Date.parse(answer.platformUpdatedAt) !== row.updatedAt.getTime()) {
        return { reason: "tenant_has_other_values", status: null };
      }
      if ((answer.suspendedAt !== null) !== suspended) {
        return { reason: "tenant_bad_answer", status: null };
      }
      return null;
    } catch (error) {
      if (error instanceof TenantApiError && !error.mayPass) {
        return { reason: error.code, status: error.status };
      }
      // The service key is missing or is not this tenant's.
      if (error instanceof TenantSecretError) return { reason: error.name, status: null };
      throw error;
    }
  }

  async #saveConfirmed(tenantId: string, updatedAt: Date, requestId: string): Promise<void> {
    const saved = await this.prisma.$transaction(async (tx) => {
      if (!(await new LimitsPushRepository(tx).confirm(tenantId, updatedAt))) return false;
      await this.audit.append(tx, {
        actor: { type: "system" },
        tenantId,
        action: "tenant.limits_pushed",
        requestId,
        details: { platformUpdatedAt: updatedAt },
      });
      return true;
    });
    if (saved) this.#logger.log(`Tenant ${tenantId} has its newest limits (request ${requestId})`);
  }

  /** Once per change, however often it is tried. The scheduled job keeps trying. */
  async #saveRefusal(
    tenantId: string,
    updatedAt: Date,
    requestId: string,
    { reason, status }: Refusal,
  ): Promise<void> {
    const isNew = await this.prisma.$transaction(async (tx) => {
      if (await new LimitsPushRepository(tx).refusalIsKnown(tenantId, updatedAt)) return false;
      await this.audit.append(tx, {
        actor: { type: "system" },
        tenantId,
        action: REFUSED_ACTION,
        requestId,
        details: { platformUpdatedAt: updatedAt, reason, status },
      });
      return true;
    });
    if (!isNew) return;
    const http = status === null ? "" : `, HTTP ${status}`;
    this.#logger.error(
      `Tenant ${tenantId} did not take its newest limits: ${reason}${http} (request ${requestId}). ` +
        "Somebody has to fix this; it is tried again every 10 minutes",
    );
  }
}
