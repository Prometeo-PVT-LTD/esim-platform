import type { Prisma } from "../../generated/prisma/client.js";
import { isUuid } from "../../core/uuid.js";
import { INTERNAL_PLAN_CODE } from "./internal-plan.js";
import { PlansRepository } from "./plans.repository.js";

export class PlanNotFoundError extends Error {
  override readonly name = "PlanNotFoundError";
  constructor() {
    super("There is no plan with this id");
  }
}

export class PlanRetiredError extends Error {
  override readonly name = "PlanRetiredError";
  constructor() {
    super("The plan is retired and cannot be chosen");
  }
}

export interface CopyPlanLimitsInput {
  readonly planId: string;
  /** A tenant without limits yet. */
  readonly tenantId: string;
  /** Stored as updated_at. A JavaScript date has whole milliseconds, as the tenant needs. */
  readonly now: Date;
  /**
   * Accepts the plan INTERNAL although it is retired. Only for creating the platform's own
   * tenant; never set it from what a form sends. Other retired plans are still refused.
   */
  readonly allowInternalPlan?: boolean;
}

/**
 * Copies a plan's limits into a new tenant_limit row, inside the caller's transaction. Later
 * changes to the plan do not reach the tenant. Throws PlanNotFoundError or PlanRetiredError;
 * let the error undo the transaction.
 */
export async function copyPlanLimits(
  tx: Prisma.TransactionClient,
  { planId, tenantId, now, allowInternalPlan = false }: CopyPlanLimitsInput,
): Promise<void> {
  const plan = isUuid(planId) ? await new PlansRepository(tx).findForCopy(planId) : null;
  if (!plan) throw new PlanNotFoundError();
  const allowed =
    plan.status === "active" || (allowInternalPlan && plan.code === INTERNAL_PLAN_CODE);
  if (!allowed) throw new PlanRetiredError();

  await tx.tenantLimit.create({
    data: {
      tenantId,
      maxSubResellers: plan.maxSubResellers,
      maxEsims: plan.maxEsims,
      maxUsers: plan.maxUsers,
      maxPackageTemplates: plan.maxPackageTemplates,
      maxStorageGb: plan.maxStorageGb,
      customBranding: plan.customBranding,
      customDomain: plan.customDomain,
      apiAccess: plan.apiAccess,
      isCustom: false,
      updatedById: null,
      updatedAt: now,
    },
  });
}
