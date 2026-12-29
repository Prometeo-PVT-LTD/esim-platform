import { Prisma } from "../../generated/prisma/client.js";
import type { AuditRow } from "./audit-hash.js";

/** One stored row, with what is needed to check its place in the chain. */
export interface ChainRow extends AuditRow {
  readonly prev_hash: string | null;
  readonly hash: string;
  /** False if the stored time has microseconds, which the writer never stores. */
  readonly whole_ms: boolean;
}

/** An event as it is shown to staff. details.actor says who caused it. */
const EVENT_COLUMNS = {
  id: true,
  platformUserId: true,
  tenantId: true,
  action: true,
  details: true,
  requestId: true,
  createdAt: true,
} as const satisfies Prisma.PlatformAuditEventSelect;

export type AuditEvent = Prisma.PlatformAuditEventGetPayload<{ select: typeof EVENT_COLUMNS }>;

export interface AuditEventFilter {
  readonly platformUserId?: string;
  readonly actorType?: string;
  readonly tenantId?: string;
  readonly action?: string;
  /** Actions that start with this text, taken literally (% and _ are not wildcards). */
  readonly actionPrefix?: string;
  readonly requestId?: string;
  /** Included. */
  readonly from?: Date;
  /** Not included. */
  readonly to?: Date;
}

/**
 * Prisma's startsWith becomes LIKE without escaping, so % and _ in the text would act as
 * wildcards. Escapes them, and the backslash itself, so the text is matched as written.
 */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Reads platform_audit_event. Rows are only ever added, by the AuditWriter. */
export class AuditRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  /** The next rows in chain order, after the row with this id (null: from the start). */
  async chainRowsAfter(afterId: string | null, limit: number): Promise<ChainRow[]> {
    // The database compares the times, because a JavaScript date has no microseconds.
    const after = afterId
      ? Prisma.sql`WHERE (created_at, id) > (
          SELECT created_at, id FROM platform_audit_event WHERE id = ${afterId}::uuid)`
      : Prisma.empty;
    return this.db.$queryRaw<ChainRow[]>`
      SELECT id::text, platform_user_id::text, tenant_id::text, action, details, request_id,
             created_at, prev_hash, hash,
             created_at = date_trunc('milliseconds', created_at) AS whole_ms
      FROM platform_audit_event
      ${after}
      ORDER BY created_at, id
      LIMIT ${limit}`;
  }
  /** Events that match every given filter, newest first, after the event with id afterId. */
  async newestFirst(
    filter: AuditEventFilter,
    limit: number,
    afterId?: string,
  ): Promise<AuditEvent[]> {
    const { actorType, actionPrefix, from, to, ...columns } = filter;
    return this.db.platformAuditEvent.findMany({
      where: {
        ...columns,
        createdAt: { gte: from, lt: to },
        ...(actorType && { details: { path: ["actor"], equals: actorType } }),
        ...(actionPrefix && { AND: [{ action: { startsWith: likeLiteral(actionPrefix) } }] }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      ...(afterId && { cursor: { id: afterId }, skip: 1 }),
      select: EVENT_COLUMNS,
    });
  }
}
