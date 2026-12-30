import { likeLiteral } from "../../core/database/like-literal.js";
import { Prisma, type TenantLimit, type TenantStatus } from "../../generated/prisma/client.js";
import type { TenantLimitsUpdate, TenantListQuery, TenantUpdate } from "./tenants.schemas.js";

/** The tenant's own columns. */
const DETAIL_COLUMNS = {
  id: true,
  name: true,
  slug: true,
  status: true,
  ownerName: true,
  ownerEmail: true,
  billingEmail: true,
  country: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} as const satisfies Prisma.TenantSelect;

/**
 * The only columns staff see. Everything is named, so a new column is never shown by
 * accident, and secret names, server details and the Yesim connection are never even read.
 */
const TENANT_COLUMNS = {
  ...DETAIL_COLUMNS,
  // At most one: a partial unique index allows one current subscription per tenant.
  subscriptions: {
    where: { status: { in: ["trial", "active", "past_due"] } },
    select: { status: true, plan: { select: { id: true, code: true, name: true } } },
  },
  limit: {
    select: {
      maxSubResellers: true,
      maxEsims: true,
      maxUsers: true,
      maxPackageTemplates: true,
      maxStorageGb: true,
      customBranding: true,
      customDomain: true,
      apiAccess: true,
      isCustom: true,
      updatedAt: true,
      confirmedUpdatedAt: true,
    },
  },
  deployment: { select: { status: true, provisionedAt: true } },
} as const satisfies Prisma.TenantSelect;

export type TenantRow = Prisma.TenantGetPayload<{ select: typeof TENANT_COLUMNS }>;

export type TenantDetails = Prisma.TenantGetPayload<{ select: typeof DETAIL_COLUMNS }>;

export interface UsageRow {
  readonly tenantId: string;
  readonly takenAt: Date;
  readonly subResellerCount: number;
  readonly agentCount: number;
  readonly esimCount: number;
  readonly userCount: number;
  readonly storageGb: string;
}

const DELETED: Prisma.TenantWhereInput = {
  OR: [{ status: "deleted" }, { deletedAt: { not: null } }],
};

/** Reads and writes tenant, with what the tenant endpoints show from other tables. */
export class TenantsRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  /**
   * Newest first. The ids are UUIDv7, so their order is the order of creation. Deleted
   * tenants are found only when that status is asked for.
   */
  async list(query: Omit<TenantListQuery, "limit">, take: number): Promise<TenantRow[]> {
    const { status, search, cursor } = query;
    const and: Prisma.TenantWhereInput[] = [
      status === "deleted" ? DELETED : { NOT: DELETED, status },
    ];
    if (cursor) and.push({ id: { lt: cursor } });
    if (search) {
      const text = { contains: likeLiteral(search), mode: "insensitive" } as const;
      and.push({ OR: [{ name: text }, { slug: text }] });
    }
    return this.db.tenant.findMany({
      where: { AND: and },
      orderBy: { id: "desc" },
      take,
      select: TENANT_COLUMNS,
    });
  }

  async find(id: string): Promise<TenantRow | null> {
    return this.db.tenant.findUnique({ where: { id }, select: TENANT_COLUMNS });
  }

  /**
   * The tenant, locked until the transaction ends, so two changes at once run one after the
   * other. NO KEY: a plain FOR UPDATE would also block audit rows about this tenant, which
   * could end in a deadlock. Only the tenant's own columns: Prisma reads other tables with
   * parallel queries, which one transaction's connection should not get.
   */
  async findForChange(id: string): Promise<TenantDetails | null> {
    await this.db.$queryRaw`
      SELECT id::text FROM tenant WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    return this.db.tenant.findUnique({ where: { id }, select: DETAIL_COLUMNS });
  }

  async update(id: string, changes: TenantUpdate): Promise<TenantDetails> {
    return this.db.tenant.update({ where: { id }, data: changes, select: DETAIL_COLUMNS });
  }

  async setStatus(id: string, status: TenantStatus): Promise<void> {
    await this.db.tenant.update({ where: { id }, data: { status }, select: { id: true } });
  }

  /** The tenant's limits, locked until the transaction ends. Lock the tenant first. */
  async limitsForChange(tenantId: string): Promise<TenantLimit | null> {
    await this.db.$queryRaw`
      SELECT tenant_id::text FROM tenant_limit
      WHERE tenant_id = ${tenantId}::uuid FOR NO KEY UPDATE`;
    return this.db.tenantLimit.findUnique({ where: { tenantId } });
  }

  /** Saves limits changed by a staff member, as a custom deal. */
  async updateLimits(
    tenantId: string,
    changes: TenantLimitsUpdate,
    updatedAt: Date,
    staffId: string,
  ): Promise<TenantLimit> {
    return this.db.tenantLimit.update({
      where: { tenantId },
      data: { ...changes, isCustom: true, updatedById: staffId, updatedAt },
    });
  }

  /** Moves updated_at when the status changes, because the tenant gets both together. */
  async moveLimitsTime(tenantId: string, updatedAt: Date): Promise<void> {
    await this.db.tenantLimit.update({ where: { tenantId }, data: { updatedAt } });
  }

  async isOnTrial(tenantId: string): Promise<boolean> {
    return (await this.db.tenantSubscription.count({ where: { tenantId, status: "trial" } })) > 0;
  }

  /** The newest usage snapshot of each tenant that has one, one index lookup per tenant. */
  async latestUsage(tenantIds: readonly string[]): Promise<UsageRow[]> {
    if (tenantIds.length === 0) return [];
    return this.db.$queryRaw<UsageRow[]>`
      SELECT wanted.id::text AS "tenantId", newest.*
      FROM unnest(${[...tenantIds]}::uuid[]) AS wanted(id)
      CROSS JOIN LATERAL (
        SELECT taken_at AS "takenAt", sub_reseller_count AS "subResellerCount",
               agent_count AS "agentCount", esim_count AS "esimCount",
               user_count AS "userCount", storage_gb::text AS "storageGb"
        FROM tenant_usage_snapshot
        WHERE tenant_id = wanted.id
        ORDER BY taken_at DESC, id DESC
        LIMIT 1
      ) AS newest`;
  }
}
