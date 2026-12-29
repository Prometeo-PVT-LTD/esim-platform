import type { DeploymentStatus, Prisma } from "../../generated/prisma/client.js";

export interface DeploymentState {
  readonly status: DeploymentStatus;
  /** When the tenant first went live. Null while it is being set up. */
  readonly provisionedAt: Date | null;
}

/** Reads tenant_deployment. */
export class DeploymentRepository {
  constructor(private readonly db: Pick<Prisma.TransactionClient, "tenantDeployment">) {}

  /** Null if the tenant has no deployment row. */
  async findState(tenantId: string): Promise<DeploymentState | null> {
    return this.db.tenantDeployment.findUnique({
      where: { tenantId },
      select: { status: true, provisionedAt: true },
    });
  }
}
