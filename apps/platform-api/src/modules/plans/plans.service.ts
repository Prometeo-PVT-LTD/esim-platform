import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../../core/database/prisma.service.js";
import { errorBody } from "../../core/http/error-body.js";
import { isUuid } from "../../core/uuid.js";
import { Prisma, type SubscriptionPlan } from "../../generated/prisma/client.js";
import { type AuditEventInput, AuditWriter } from "../audit/audit-writer.js";
import { changedValues } from "../audit/changed-values.js";
import type { AuditDetails } from "../audit/redact-details.js";
import { PlansRepository } from "./plans.repository.js";
import type { PlanCreate, PlanListQuery, PlanUpdate } from "./plans.schemas.js";

export const PLAN_MESSAGES = {
  notFound: "There is no plan with this id",
  codeTaken: "Another plan already has this code",
  retired: "A retired plan cannot be changed",
  alreadyRetired: "The plan is already retired",
} as const;

/** Text staff can write anything in. The audit log only says that it changed. */
const FREE_TEXT = ["description"] as const satisfies (keyof PlanUpdate)[];

export type PlanAuditAction = "plan.create" | "plan.update" | "plan.retire";

/** Makes the audit event of a change, with the staff member and the request it came from. */
export type PlanAuditEvent = (action: PlanAuditAction, details: AuditDetails) => AuditEventInput;

/** A plan as the API shows it: the price as text with 6 decimals. */
export type PlanView = Omit<SubscriptionPlan, "price"> & { readonly price: string };

function viewOf(plan: SubscriptionPlan): PlanView {
  return { ...plan, price: plan.price.toFixed(6) };
}

/**
 * Lists and changes plans. Changing a plan never touches tenant_limit, so existing tenants
 * keep their limits. It does not check permissions: the endpoints do that first.
 */
@Injectable()
export class PlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditWriter,
  ) {}

  async list(filter: PlanListQuery): Promise<PlanView[]> {
    return (await new PlansRepository(this.prisma).list(filter)).map(viewOf);
  }

  async get(id: string): Promise<PlanView> {
    return viewOf(found(isUuid(id) ? await new PlansRepository(this.prisma).find(id) : null));
  }

  async create(input: PlanCreate, event: PlanAuditEvent): Promise<PlanView> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const plan = viewOf(await new PlansRepository(tx).insert(input));
        const { id: planId, description, ...after } = plan;
        await this.audit.append(
          tx,
          event("plan.create", {
            planId,
            before: null,
            after,
            ...(description !== null && { textChanged: FREE_TEXT }),
          }),
        );
        return plan;
      });
    } catch (error) {
      // The only unique value a caller chooses is the code.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw conflict(PLAN_MESSAGES.codeTaken);
      }
      throw error;
    }
  }

  /** Changes only the given fields. When nothing is different, nothing is saved. */
  async update(id: string, input: PlanUpdate, event: PlanAuditEvent): Promise<PlanView> {
    return this.change(id, async (tx, plans, plan) => {
      if (plan.status === "retired") throw conflict(PLAN_MESSAGES.retired);
      const names = (Object.keys(input) as (keyof PlanUpdate)[]).filter(
        (name) => input[name] !== undefined && input[name] !== plan[name],
      );
      if (names.length === 0) return plan;

      const changes = Object.fromEntries(names.map((name) => [name, input[name]]));
      const updated = viewOf(await plans.update(id, changes));
      await this.audit.append(
        tx,
        event("plan.update", { planId: id, ...changedValues(names, FREE_TEXT, plan, updated) }),
      );
      return updated;
    });
  }

  /** For good: there is no way back to active. The plan and its subscriptions stay. */
  async retire(id: string, event: PlanAuditEvent): Promise<PlanView> {
    return this.change(id, async (tx, plans, plan) => {
      if (plan.status === "retired") throw conflict(PLAN_MESSAGES.alreadyRetired);
      const retired = viewOf(await plans.retire(id));
      await this.audit.append(
        tx,
        event("plan.retire", {
          planId: id,
          before: { status: plan.status },
          after: { status: retired.status },
        }),
      );
      return retired;
    });
  }

  /** Runs a change in one transaction, with the plan locked. */
  private async change(
    id: string,
    work: (
      tx: Prisma.TransactionClient,
      plans: PlansRepository,
      plan: PlanView,
    ) => Promise<PlanView>,
  ): Promise<PlanView> {
    if (!isUuid(id)) throw notFound();
    return this.prisma.$transaction(async (tx) => {
      const plans = new PlansRepository(tx);
      return work(tx, plans, viewOf(found(await plans.findForChange(id))));
    });
  }
}

function found(plan: SubscriptionPlan | null): SubscriptionPlan {
  if (!plan) throw notFound();
  return plan;
}

function notFound(): NotFoundException {
  return new NotFoundException(errorBody("not_found", PLAN_MESSAGES.notFound));
}

function conflict(message: string): ConflictException {
  return new ConflictException(errorBody("conflict", message));
}
