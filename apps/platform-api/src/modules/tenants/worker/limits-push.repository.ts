import { Prisma, type TenantStatus } from "../../../generated/prisma/client.js";

/** What a tenant is sent, and whether it should be. */
export interface PushRow {
  readonly slug: string;
  readonly status: TenantStatus;
  readonly maxSubResellers: number | null;
  readonly maxEsims: number | null;
  readonly maxUsers: number | null;
  readonly maxPackageTemplates: number | null;
  readonly customBranding: boolean;
  readonly customDomain: boolean;
  readonly apiAccess: boolean;
  readonly updatedAt: Date;
}

export const REFUSED_ACTION = "tenant.limits_push_refused";

/**
 * Tenants that must hear about a change and have not confirmed it. Never one that is not live
 * yet: the create-tenant workflow sends its first limits. Times are compared in whole
 * milliseconds, because that is what a tenant is sent.
 */
const WAITING = Prisma.sql`
  FROM tenant t
  JOIN tenant_limit l ON l.tenant_id = t.id
  JOIN tenant_deployment d ON d.tenant_id = t.id
  WHERE t.status IN ('trial', 'active', 'suspended') AND t.deleted_at IS NULL
    AND d.provisioned_at IS NOT NULL
    AND date_trunc('milliseconds', l.updated_at)
      IS DISTINCT FROM date_trunc('milliseconds', l.confirmed_updated_at)`;

/** Reads what tenants must be sent, and saves what they confirmed. */
export class LimitsPushRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  async waitingIds(): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`SELECT t.id::text ${WAITING}`;
    return rows.map((row) => row.id);
  }

  /**
   * The newest limits and status, or null when there is nothing to send. One statement on
   * purpose: with two, a suspend in between would be sent as "not suspended" with the time of
   * the suspend, and then be taken for confirmed.
   */
  async waiting(tenantId: string): Promise<PushRow | null> {
    const [row] = await this.db.$queryRaw<PushRow[]>`
      SELECT t.slug, t.status::text AS status,
             l.max_sub_resellers AS "maxSubResellers", l.max_esims AS "maxEsims",
             l.max_users AS "maxUsers", l.max_package_templates AS "maxPackageTemplates",
             l.custom_branding AS "customBranding", l.custom_domain AS "customDomain",
             l.api_access AS "apiAccess", l.updated_at AS "updatedAt"
      ${WAITING} AND t.id = ${tenantId}::uuid`;
    return row ?? null;
  }

  /** Only ever forward. False when this or a newer value was already confirmed. */
  async confirm(tenantId: string, updatedAt: Date): Promise<boolean> {
    const { count } = await this.db.tenantLimit.updateMany({
      where: {
        tenantId,
        OR: [{ confirmedUpdatedAt: null }, { confirmedUpdatedAt: { lt: updatedAt } }],
      },
      data: { confirmedUpdatedAt: updatedAt },
    });
    return count > 0;
  }

  /** Whether the audit log already says that this change was refused. */
  async refusalIsKnown(tenantId: string, updatedAt: Date): Promise<boolean> {
    const known = await this.db.platformAuditEvent.findFirst({
      where: {
        tenantId,
        action: REFUSED_ACTION,
        details: { path: ["platformUpdatedAt"], equals: updatedAt.toISOString() },
      },
      select: { id: true },
    });
    return known !== null;
  }
}
