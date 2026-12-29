import { isUuid } from "../../core/uuid.js";

/** The same rule as the database's check on tenant.slug. */
const SLUG = /^[a-z][a-z0-9]{2,31}$/;

/** Thrown when a tenant's id or slug is not valid. Never repeats the value. */
export class InvalidTenantRefError extends Error {
  override readonly name = "InvalidTenantRefError";
}

/**
 * Which tenant an action is for. Can only be made by TenantRef.of, which checks both
 * values, so any code that receives one can safely use the slug in a name.
 */
export class TenantRef {
  private constructor(
    /** The tenant's UUID, in lowercase. */
    readonly id: string,
    readonly slug: string,
  ) {
    Object.freeze(this);
  }

  static of(id: string, slug: string): TenantRef {
    if (!isUuid(id)) {
      throw new InvalidTenantRefError("The tenant id must be a UUID");
    }
    if (!SLUG.test(slug)) {
      throw new InvalidTenantRefError(
        "The tenant slug must be 3 to 32 lowercase letters and digits, starting with a letter",
      );
    }
    return new TenantRef(id.toLowerCase(), slug);
  }
}

const MANAGED_LABEL = "strata.managed";
const TENANT_ID_LABEL = "strata.tenant-id";

/** The labels on everything we create in Podman for a tenant. */
export function tenantLabels(tenant: TenantRef): Record<string, string> {
  return { [MANAGED_LABEL]: "true", [TENANT_ID_LABEL]: tenant.id };
}

/** The tenant id on the labels. Null if we did not make the thing or the id is not a UUID. */
export function labelledTenantId(labels: Readonly<Record<string, string>>): string | null {
  const id = labels[TENANT_ID_LABEL];
  if (labels[MANAGED_LABEL] !== "true" || !id || !isUuid(id)) return null;
  return id.toLowerCase();
}

/** True only when both labels are there and name this tenant. */
export function belongsToTenant(
  labels: Readonly<Record<string, string>>,
  tenant: TenantRef,
): boolean {
  return labels[MANAGED_LABEL] === "true" && labels[TENANT_ID_LABEL] === tenant.id;
}
