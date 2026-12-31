import { Logger } from "@nestjs/common";
import type { Clock } from "../../core/clock.js";
import type { PrismaService } from "../../core/database/prisma.service.js";
import { errorCode } from "../../core/error-code.js";
import type { AuditWriter } from "../audit/audit-writer.js";
import type { PodmanClient } from "../deploy/podman/podman-client.js";
import { PodmanError } from "../deploy/podman/podman-errors.js";
import { formSecretSlug } from "../secrets/secret-names.js";
import { labelledTenantId } from "../secrets/tenant-ref.js";

const MIN_AGE_MS = 24 * 60 * 60 * 1000;

export type CleanupPodman = Pick<
  PodmanClient,
  "secretNames" | "inspectSecret" | "removeSecret" | "containerNames"
>;

interface Leftover {
  readonly id: string;
  readonly tenantId: string;
}

/**
 * Deletes secrets that a new-tenant form left behind when it was never finished. The rules are
 * in Development Reference 5.2. A secret is deleted only if all of them are met; anything
 * unclear is left alone.
 */
export class SecretCleanup {
  readonly #logger = new Logger("SecretCleanup");

  constructor(
    private readonly podman: CleanupPodman,
    private readonly prisma: PrismaService,
    private readonly audit: Pick<AuditWriter, "appendAlone">,
    private readonly clock: Clock,
  ) {}

  async run(): Promise<void> {
    const databaseCreatedAt = await this.#databaseCreatedAt();
    if (!databaseCreatedAt) {
      this.#logger.error("No leftover secrets were cleaned up: the database's age is unknown");
      return;
    }
    for (const name of await this.podman.secretNames()) {
      const slug = formSecretSlug(name);
      if (!slug) continue;
      try {
        const leftover = await this.#findLeftover(name, slug, databaseCreatedAt);
        if (leftover) await this.#delete(name, leftover);
      } catch (error) {
        // One problem must not keep the others from being cleaned up. The next run tries again.
        const problem = error instanceof PodmanError ? error.message : errorCode(error);
        this.#logger.error(`Leftover secret ${name} was not cleaned up: ${problem}`);
      }
    }
  }

  /** When the first migration ran. A reset starts this again; a restored backup keeps it. */
  async #databaseCreatedAt(): Promise<Date | null> {
    const [row] = await this.prisma.$queryRaw<{ createdAt: Date | null }[]>`
      SELECT min(started_at) AS "createdAt" FROM _prisma_migrations`;
    return row?.createdAt ?? null;
  }

  /** The secret, if it may be deleted. */
  async #findLeftover(
    name: string,
    slug: string,
    databaseCreatedAt: Date,
  ): Promise<Leftover | null> {
    const secret = await this.podman.inspectSecret(name);
    const tenantId = secret && labelledTenantId(secret.labels);
    if (!tenantId || !secret.changedAt) return null;
    if (this.clock.now().getTime() - secret.changedAt.getTime() <= MIN_AGE_MS) return null;

    // A deleted tenant still has its row, so its secrets are not leftovers.
    const where = { id: tenantId };
    if (await this.prisma.tenant.findUnique({ where, select: { id: true } })) return null;

    // Without a form for this tenant and slug, nothing shows that a form left it behind.
    const form = await this.prisma.tenantFormSubmission.findUnique({
      where: { tenantId },
      select: { slug: true },
    });
    if (form?.slug !== slug) return null;

    // A slug has no dashes, so this cannot match another tenant's containers.
    const containers = await this.podman.containerNames();
    if (containers.some((container) => container.startsWith(`strata-${slug}-`))) return null;

    // Older than the database: it was reset, so a missing tenant row proves nothing.
    if (secret.changedAt <= databaseCreatedAt) {
      this.#logger.warn(
        `Secret ${name} has no tenant but is older than the database, so it is kept. ` +
          "Remove it by hand if it is not needed",
      );
      return null;
    }
    return { id: secret.id, tenantId };
  }

  async #delete(name: string, { id, tenantId }: Leftover): Promise<void> {
    // First the event, so a crash can never leave a deletion without a record. The tenant id
    // goes in the details, because the column only takes tenants that exist.
    await this.audit.appendAlone({
      actor: { type: "system" },
      tenantId: null,
      action: "secret.cleanup",
      requestId: null,
      details: { name, tenantId },
    });
    // By id: a secret stored under this name in the meantime has another one, and is kept.
    await this.podman.removeSecret(id);
    this.#logger.log(`Deleted leftover secret ${name}`);
  }
}
