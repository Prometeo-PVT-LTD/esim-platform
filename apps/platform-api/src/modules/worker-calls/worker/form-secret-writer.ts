import type { PrismaService } from "../../../core/database/prisma.service.js";
import type { AuditWriter } from "../../audit/audit-writer.js";
import type { PodmanClient, PodmanSecret } from "../../deploy/podman/podman-client.js";
import type { TenantSecrets } from "../../secrets/podman-secret-store.js";
import { type FormPurpose, secretName } from "../../secrets/secret-names.js";
import { belongsToTenant, labelledTenantId, type TenantRef } from "../../secrets/tenant-ref.js";
import type { FormSecretResult } from "../worker-call.js";

export type FormSecretPodman = Pick<
  PodmanClient,
  "inspectSecret" | "removeSecret" | "containerNames"
>;

/** The slug or the secret belongs to another tenant, or nothing shows whose it is. */
export class FormSecretConflictError extends Error {
  override readonly name = "FormSecretConflictError";
}

/** The caller gave up before anything was changed. */
export class CallerGoneError extends Error {
  override readonly name = "CallerGoneError";
}

interface Found {
  readonly name: string;
  readonly secret: PodmanSecret | null;
  /** The tenant id on the label, when an unfinished form of another tenant left it behind. */
  readonly orphanOf: string | null;
}

/** A tenant has an SFTP key or a password, so storing one removes the other. */
const OTHER_SFTP: Partial<Record<FormPurpose, FormPurpose>> = {
  "sftp-key": "sftp-password",
  "sftp-password": "sftp-key",
};

/** Stores and replaces the three secrets of the new-tenant form (Development Reference 5.2). */
export class FormSecretWriter {
  /** The last call for each slug. */
  readonly #last = new Map<string, Promise<unknown>>();

  constructor(
    private readonly podman: FormSecretPodman,
    private readonly secrets: TenantSecrets,
    private readonly prisma: PrismaService,
    private readonly audit: Pick<AuditWriter, "appendAlone">,
  ) {}

  /**
   * Calls for one slug run one after the other. So a slow call that its caller gave up on can
   * never write over the value of a later one.
   */
  async store(
    tenant: TenantRef,
    purpose: FormPurpose,
    value: string,
    call: { readonly requestId: string; readonly callerGone: AbortSignal },
  ): Promise<FormSecretResult> {
    const before = this.#last.get(tenant.slug) ?? Promise.resolve();
    const run = before.then(() => this.#store(tenant, purpose, value, call));
    const settled = run.catch(() => undefined);
    this.#last.set(tenant.slug, settled);
    try {
      return await run;
    } finally {
      if (this.#last.get(tenant.slug) === settled) this.#last.delete(tenant.slug);
    }
  }

  async #store(
    tenant: TenantRef,
    purpose: FormPurpose,
    value: string,
    { requestId, callerGone }: { requestId: string; callerGone: AbortSignal },
  ): Promise<FormSecretResult> {
    await this.#checkSlug(tenant);
    // Both are checked before anything is changed.
    const own = await this.#find(tenant, purpose);
    const otherPurpose = OTHER_SFTP[purpose];
    const other = otherPurpose ? await this.#find(tenant, otherPurpose) : null;
    if (callerGone.aborted) throw new CallerGoneError();

    const store = this.secrets.forTenant(tenant);
    if (own.orphanOf) await this.#removeOrphan(own, tenant, requestId);
    if (own.secret && !own.orphanOf) await store.rotate(own.name, value);
    else await store.put(own.name, value);

    if (other?.orphanOf) await this.#removeOrphan(other, tenant, requestId);
    else if (other?.secret) await store.delete(other.name);
    return {
      name: own.name,
      result: own.secret ? "replaced" : "created",
      removed: other?.secret ? other.name : null,
    };
  }

  /** Refuses a slug that another tenant has, and a tenant that has another slug. */
  async #checkSlug(tenant: TenantRef): Promise<void> {
    const rows = await this.prisma.tenant.findMany({
      where: { OR: [{ id: tenant.id }, { slug: tenant.slug, slugReleasedAt: null }] },
      select: { id: true, slug: true },
    });
    if (rows.some((row) => row.id !== tenant.id || row.slug !== tenant.slug)) {
      throw new FormSecretConflictError();
    }
  }

  /** The secret, if there is one. Throws when this tenant may not replace it. */
  async #find(tenant: TenantRef, purpose: FormPurpose): Promise<Found> {
    const name = secretName(tenant, purpose);
    const secret = await this.podman.inspectSecret(name);
    if (!secret || belongsToTenant(secret.labels, tenant)) return { name, secret, orphanOf: null };

    const otherId = labelledTenantId(secret.labels);
    if (!otherId) throw new FormSecretConflictError();
    // Also a deleted or cancelled tenant's: its secrets are not leftovers of a form.
    const row = await this.prisma.tenant.findUnique({
      where: { id: otherId },
      select: { id: true },
    });
    if (row) throw new FormSecretConflictError();
    // A slug has no dashes, so this cannot match another tenant's containers.
    const containers = await this.podman.containerNames();
    if (containers.some((container) => container.startsWith(`strata-${tenant.slug}-`))) {
      throw new FormSecretConflictError();
    }
    return { name, secret, orphanOf: otherId };
  }

  /**
   * First the event, so a crash can never leave a removal without a record. In a transaction
   * of its own: the form's transaction in the API is still open. The tenant ids go in the
   * details, because the column only takes tenants that exist.
   */
  async #removeOrphan(orphan: Found, tenant: TenantRef, requestId: string): Promise<void> {
    await this.audit.appendAlone({
      actor: { type: "system" },
      tenantId: null,
      action: "secret.orphan_replaced",
      requestId,
      details: { name: orphan.name, tenantId: orphan.orphanOf, newTenantId: tenant.id },
    });
    await this.podman.removeSecret(orphan.secret!.id);
  }
}
