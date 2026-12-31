import type { Prisma } from "../../generated/prisma/client.js";

/**
 * Locks a slug until the transaction ends, so two forms with the same slug, or a form and the
 * release of the slug, run one after the other (Development Reference 5.2).
 */
export async function lockSlug(tx: Prisma.TransactionClient, slug: string): Promise<void> {
  // $executeRaw: the lock function returns no value, which $queryRaw cannot read.
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`tenant-slug:${slug}`}, 0))`;
}
