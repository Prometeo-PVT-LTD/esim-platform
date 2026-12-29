import { Logger } from "@nestjs/common";
import type { PrismaService } from "../../core/database/prisma.service.js";
import { verifyAuditChain } from "../audit/audit-chain.js";
import type { AuditWriter } from "../audit/audit-writer.js";

/**
 * Checks the whole audit chain. If it is broken, that is logged as an error and added to the
 * audit log, without anything about the row. The audit-verify command shows where it is.
 */
export class AuditCheck {
  readonly #logger = new Logger("AuditCheck");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: Pick<AuditWriter, "appendAlone">,
  ) {}

  async run(): Promise<void> {
    const result = await verifyAuditChain(this.prisma);
    if (result.ok) {
      this.#logger.log(`The audit log is good (${result.rows} events)`);
      return;
    }
    this.#logger.error("The audit log is BROKEN. Run the audit-verify command to see where");
    await this.audit.appendAlone({
      actor: { type: "system" },
      tenantId: null,
      action: "audit.chain_broken",
      requestId: null,
    });
  }
}
