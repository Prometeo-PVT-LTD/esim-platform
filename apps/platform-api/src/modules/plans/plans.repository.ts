import type { Prisma, SubscriptionPlan } from "../../generated/prisma/client.js";
import type { PlanCreate, PlanListQuery, PlanUpdate } from "./plans.schemas.js";

/** Reads and writes subscription_plan. Plans are never deleted. */
export class PlansRepository {
  constructor(private readonly db: Prisma.TransactionClient) {}

  async list(filter: PlanListQuery): Promise<SubscriptionPlan[]> {
    return this.db.subscriptionPlan.findMany({
      where: { status: filter.status },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
  }

  async find(id: string): Promise<SubscriptionPlan | null> {
    return this.db.subscriptionPlan.findUnique({ where: { id } });
  }

  /** The plan, locked until the transaction ends, so nobody else can change it. */
  async findForChange(id: string): Promise<SubscriptionPlan | null> {
    await this.db.$queryRaw`
      SELECT id::text FROM subscription_plan WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    return this.find(id);
  }

  /**
   * The plan, locked until the transaction ends, so it cannot be changed or retired while
   * its limits are copied. Several copies may run at once.
   */
  async findForCopy(id: string): Promise<SubscriptionPlan | null> {
    await this.db.$queryRaw`
      SELECT id::text FROM subscription_plan WHERE id = ${id}::uuid FOR SHARE`;
    return this.find(id);
  }

  async insert(plan: PlanCreate): Promise<SubscriptionPlan> {
    return this.db.subscriptionPlan.create({ data: plan });
  }

  async update(id: string, changes: PlanUpdate): Promise<SubscriptionPlan> {
    return this.db.subscriptionPlan.update({ where: { id }, data: changes });
  }

  async retire(id: string): Promise<SubscriptionPlan> {
    return this.db.subscriptionPlan.update({ where: { id }, data: { status: "retired" } });
  }
}
