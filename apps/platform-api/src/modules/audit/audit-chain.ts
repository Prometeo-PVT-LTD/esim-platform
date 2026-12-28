import type { Prisma } from "../../generated/prisma/client.js";
import { computeAuditHash } from "./audit-hash.js";
import { AuditRepository, type ChainRow } from "./audit.repository.js";

/**
 * Why a row is broken:
 * - "link": it does not follow the row before it. A row was removed, added or moved here,
 *   or the row before it was changed and given a new hash.
 * - "content": its values do not match its own hash. The row was changed.
 */
export type AuditChainProblem = "link" | "content";

export type AuditChainResult =
  /** latestHash is null when there are no rows. */
  | { readonly ok: true; readonly rows: number; readonly latestHash: string | null }
  /** The first broken row. position counts from 1. */
  | {
      readonly ok: false;
      readonly rowId: string;
      readonly position: number;
      readonly problem: AuditChainProblem;
    };

const BATCH_SIZE = 1000;

/**
 * Checks the whole audit chain, from the first row to the last, and stops at the first
 * broken row. Only reads, so it can run while events are being written. Used by the
 * audit-verify command and meant for the daily job.
 *
 * It cannot see that the newest rows were removed, or that every hash was calculated
 * again after a change. Both change the latest hash, so comparing that with a copy kept
 * outside the database shows them.
 */
export async function verifyAuditChain(
  db: Prisma.TransactionClient,
  batchSize: number = BATCH_SIZE,
): Promise<AuditChainResult> {
  const repository = new AuditRepository(db);
  let previous: ChainRow | null = null;
  let position = 0;

  for (;;) {
    const rows: ChainRow[] = await repository.chainRowsAfter(previous?.id ?? null, batchSize);
    for (const row of rows) {
      position += 1;
      const problem = problemOf(row, previous);
      if (problem) return { ok: false, rowId: row.id, position, problem };
      previous = row;
    }
    if (rows.length < batchSize) break;
  }
  return { ok: true, rows: position, latestHash: previous?.hash ?? null };
}

function problemOf(row: ChainRow, previous: ChainRow | null): AuditChainProblem | null {
  if (row.prev_hash !== (previous?.hash ?? null)) return "link";
  return row.whole_ms && row.hash === hashOf(row) ? null : "content";
}

/** The row's hash; null if it holds a value the writer could never have stored. */
function hashOf(row: ChainRow): string | null {
  try {
    return computeAuditHash(row.prev_hash, row);
  } catch {
    return null;
  }
}
