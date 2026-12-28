import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../../core/database/prisma.service.js";
import { isValidRequestId } from "../../core/request-id.js";
import { Prisma } from "../../generated/prisma/client.js";
import { type AuditRow, computeAuditHash } from "./audit-hash.js";
import { type AuditDetails, type JsonObject, redactDetails } from "./redact-details.js";

/**
 * Who caused the event. The writer stores the type as details.actor, because
 * platform_user_id is empty for both "system" and "unknown".
 */
export type AuditActor =
  /** A staff member. Always use this when one can be identified. */
  | { readonly type: "staff"; readonly userId: string }
  /** Work the system does itself, such as provisioning steps and scheduled jobs. */
  | { readonly type: "system" }
  /** A failed sign-in that matches no staff member. */
  | { readonly type: "unknown" };

/** What a caller records. Nothing may be forgotten: what does not apply is null. */
export interface AuditEventInput {
  readonly actor: AuditActor;
  readonly tenantId: string | null;
  /** Lowercase words joined by dots, e.g. "tenant.create". */
  readonly action: string;
  /** The request's id; null when no request caused the event, such as a scheduled job. */
  readonly requestId: string | null;
  /**
   * Before and after values, or ids such as jobId. Secret fields are redacted by name
   * only, so never pass raw errors, headers or request bodies. "actor" is reserved.
   */
  readonly details?: AuditDetails & { readonly actor?: never };
}

/** The stored row, with its place in the chain. */
export interface AppendedAuditRow extends AuditRow {
  readonly details: JsonObject;
  readonly prev_hash: string | null;
  readonly hash: string;
}

/**
 * Key of the transaction-level advisory lock that makes audit rows be written one at a
 * time, so the hash chain never splits. ("plat_aud" in ASCII.)
 */
export const AUDIT_CHAIN_LOCK_KEY = 0x706c61745f617564n;

const ACTION = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;

/** Appends rows to the hash-chained platform_audit_event table. */
@Injectable()
export class AuditWriter {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Appends one row inside the caller's transaction, so the row is saved together with
   * the change it records, or not at all. The transaction must be Read Committed (the
   * default). Call this last: other audit writes wait until the transaction ends.
   */
  async append(tx: Prisma.TransactionClient, event: AuditEventInput): Promise<AppendedAuditRow> {
    const values = checkedValues(event);

    // $executeRaw: the lock function returns no value, which $queryRaw cannot read.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_KEY})`;
    const id = await this.checkTransaction(tx);

    const [last] = await tx.$queryRaw<{ hash: string; created_at: Date }[]>`
      SELECT hash, created_at FROM platform_audit_event
      ORDER BY created_at DESC, id DESC LIMIT 1`;

    // At least 1 ms after the previous row, even if this machine's clock is behind, so
    // ordering by created_at always gives the order the rows were written in.
    const createdAt = new Date(Math.max(Date.now(), last ? last.created_at.getTime() + 1 : 0));

    const row = { id, ...values, created_at: createdAt };
    const prevHash = last?.hash ?? null;
    const hash = computeAuditHash(prevHash, row);

    await tx.platformAuditEvent.create({
      data: {
        id: row.id,
        platformUserId: row.platform_user_id,
        tenantId: row.tenant_id,
        action: row.action,
        details: row.details,
        requestId: row.request_id,
        prevHash,
        hash,
        createdAt: row.created_at,
      },
      select: { id: true },
    });
    return { ...row, prev_hash: prevHash, hash };
  }

  /**
   * Appends one row in a transaction of its own, for events that change nothing else,
   * such as a refused request.
   */
  async appendAlone(event: AuditEventInput): Promise<AppendedAuditRow> {
    return this.prisma.$transaction((tx) => this.append(tx, event), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  }

  /**
   * Refuses the two mistakes that could split the chain, and returns a new row id:
   * - no transaction: the lock is already released, so another row could come in between
   * - a stricter isolation level: the last row written by others might not be visible
   */
  private async checkTransaction(tx: Prisma.TransactionClient): Promise<string> {
    const [state] = await tx.$queryRaw<{ id: string; isolation: string; locked: boolean }[]>`
      SELECT uuidv7()::text AS id,
             current_setting('transaction_isolation') AS isolation,
             EXISTS (
               SELECT 1 FROM pg_locks
               WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
                 AND objsubid = 1
                 AND ((classid::bigint << 32) | objid::bigint) = ${AUDIT_CHAIN_LOCK_KEY}
             ) AS locked`;
    if (!state?.locked) throw new Error("audit: append must run inside a transaction");
    if (state.isolation !== "read committed") {
      throw new Error("audit: the transaction must use the Read Committed isolation level");
    }
    return state.id;
  }
}

/** Checks the caller's values and turns them into column values, exactly as stored. */
function checkedValues(event: AuditEventInput) {
  if (!ACTION.test(event.action)) {
    throw new TypeError("audit: action must be lowercase words joined by dots");
  }
  if (event.requestId !== null && !isValidRequestId(event.requestId)) {
    throw new TypeError("audit: requestId must be 1 to 200 visible ASCII characters, or null");
  }
  const details = event.details ?? {};
  if (Object.hasOwn(details, "actor")) {
    throw new TypeError("audit: details.actor is set by the writer; use the actor field");
  }
  return {
    platform_user_id: actorUserId(event.actor),
    tenant_id: event.tenantId === null ? null : checkedUuid(event.tenantId, "tenantId"),
    action: event.action,
    details: { ...redactDetails(details), actor: event.actor.type },
    request_id: event.requestId,
  };
}

function actorUserId(actor: AuditActor): string | null {
  switch (actor?.type) {
    case "staff":
      return checkedUuid(actor.userId, "actor.userId");
    case "system":
    case "unknown":
      return null;
    default:
      throw new TypeError("audit: actor must be staff, system or unknown");
  }
}

/** Lowercase, as Postgres returns it, so the hash is the same when the row is read back. */
function checkedUuid(value: string, field: string): string {
  if (!z.uuid().safeParse(value).success) throw new TypeError(`audit: ${field} must be a UUID`);
  return value.toLowerCase();
}
