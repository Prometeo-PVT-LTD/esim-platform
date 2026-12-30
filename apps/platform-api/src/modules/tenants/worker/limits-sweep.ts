import { Logger } from "@nestjs/common";
import type { PrismaService } from "../../../core/database/prisma.service.js";
import type { QueueSender } from "../../../core/queue/queue-sender.js";
import { TENANT_LIMITS_QUEUE } from "../../../core/queue/queues.js";
import { LimitsPushRepository } from "./limits-push.repository.js";

/** Sends again for every live tenant that has not confirmed its newest limits and status. */
export class LimitsSweep {
  readonly #logger = new Logger("TenantLimits");

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: Pick<QueueSender, "send">,
  ) {}

  async run(): Promise<void> {
    const ids = await new LimitsPushRepository(this.prisma).waitingIds();
    for (const tenantId of ids) {
      await this.prisma.$transaction((tx) =>
        this.sender.send(tx, TENANT_LIMITS_QUEUE, { tenantId }, { key: tenantId }),
      );
    }
    if (ids.length > 0) this.#logger.warn(`Sending again to ${ids.length} waiting tenants`);
  }
}
