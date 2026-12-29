import type { TenantRef } from "../secrets/tenant-ref.js";
import type { DeploymentRepository } from "./deployment.repository.js";

/** Thrown instead of removing anything of a tenant that is, or may be, in use. */
export class TenantNotRemovableError extends Error {
  override readonly name = "TenantNotRemovableError";

  constructor(tenant: TenantRef, reason: string) {
    super(`Nothing of tenant ${tenant.slug} was removed: ${reason}`);
  }
}

/** Decides whether a tenant's database and containers may be removed. */
export class RemovalGuard {
  constructor(private readonly deployments: Pick<DeploymentRepository, "findState">) {}

  /**
   * Passes only for a tenant that never went live: its deployment is "provisioning" or
   * "failed" and was never provisioned. A failed upgrade can also set "failed", so the
   * status alone does not prove that nobody uses the tenant.
   */
  async check(tenant: TenantRef): Promise<void> {
    const state = await this.deployments.findState(tenant.id);
    if (!state) throw new TenantNotRemovableError(tenant, "it has no deployment record");
    if (state.status !== "provisioning" && state.status !== "failed") {
      throw new TenantNotRemovableError(tenant, `its deployment is ${state.status}`);
    }
    if (state.provisionedAt) throw new TenantNotRemovableError(tenant, "it has been live");
  }
}
