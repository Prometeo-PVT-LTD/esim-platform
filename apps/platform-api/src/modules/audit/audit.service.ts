import { Injectable } from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../../core/database/prisma.service.js";
import type { AuditActor } from "./audit-writer.js";
import { type AuditEvent, AuditRepository } from "./audit.repository.js";

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

const ACTOR_TYPES = ["staff", "system", "unknown"] as const satisfies readonly AuditActor["type"][];

/** Strict: a misspelled filter is refused, instead of being ignored and listing everything. */
const listQuerySchema = z.strictObject({
  /** Events caused by this staff member. */
  platformUserId: z.uuid().optional(),
  actorType: z.enum(ACTOR_TYPES).optional(),
  tenantId: z.uuid().optional(),
  /** The exact action, e.g. "tenant.create". */
  action: z.string().min(1).optional(),
  /** Actions that start with this, e.g. "tenant." for every tenant action. */
  actionPrefix: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
  /** Events at or after this time. */
  from: z.date().optional(),
  /** Events before this time. */
  to: z.date().optional(),
  limit: z.int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  /** The nextCursor of the page before. */
  cursor: z.uuid().optional(),
});

/** Every filter is optional; an event must match all the filters given. */
export type AuditListQuery = z.input<typeof listQuerySchema>;

export interface AuditEventPage {
  /** Newest first. */
  readonly events: AuditEvent[];
  /** Pass as cursor to get the next page; null when there are no more events. */
  readonly nextCursor: string | null;
}

/**
 * Reads the audit log. It does not check permissions: an endpoint that uses it must
 * require platform_audit.view first.
 */
@Injectable()
export class AuditService {
  private readonly repository: AuditRepository;

  constructor(prisma: PrismaService) {
    this.repository = new AuditRepository(prisma);
  }

  /** One page of events, newest first. New events do not move the pages that follow. */
  async list(query: AuditListQuery = {}): Promise<AuditEventPage> {
    const { limit, cursor, ...filter } = listQuerySchema.parse(query);
    // One more than asked for, to know if there is a next page.
    const found = await this.repository.newestFirst(filter, limit + 1, cursor);
    const events = found.slice(0, limit);
    return { events, nextCursor: found.length > limit ? events.at(-1)!.id : null };
  }
}
