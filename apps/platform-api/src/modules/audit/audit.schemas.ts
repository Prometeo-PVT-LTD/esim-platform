import { z } from "zod";

// Query and response shapes of the /audit endpoints. Strict: a misspelled filter is refused
// (422) instead of being ignored and listing everything.

/** The most events one GET /audit page returns. */
export const AUDIT_PAGE_MAX = 100;
export const AUDIT_PAGE_DEFAULT = 50;
/** The most rows one export may hold; more matches are refused, not cut short. */
export const EXPORT_MAX_ROWS = 10_000;

const time = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value))
  .describe("ISO 8601 time, e.g. 2027-01-04T09:00:00Z");

const filterShape = {
  /** Events about this tenant. */
  tenantId: z.uuid().optional(),
  /** Events caused by this staff member. */
  platformUserId: z.uuid().optional(),
  /** The exact action, e.g. tenant.create. */
  action: z.string().min(1).max(200).optional(),
  /** Actions that start with this, e.g. tenant. for every tenant action. */
  actionPrefix: z.string().min(1).max(200).optional(),
  /** Events at or after this time. */
  from: time.optional(),
  /** Events before this time. */
  to: time.optional(),
};

function fromBeforeTo(value: { from?: Date | undefined; to?: Date | undefined }): boolean {
  return !value.from || !value.to || value.from < value.to;
}
const FROM_BEFORE_TO = { message: "from must be before to", path: ["to"] };

export const auditFilterQuerySchema = z
  .strictObject(filterShape)
  .refine(fromBeforeTo, FROM_BEFORE_TO);

export const auditListQuerySchema = z
  .strictObject({
    ...filterShape,
    limit: z.coerce.number().int().min(1).max(AUDIT_PAGE_MAX).default(AUDIT_PAGE_DEFAULT),
    /** The nextCursor of the page before. */
    cursor: z.uuid().optional(),
  })
  .refine(fromBeforeTo, FROM_BEFORE_TO);

export type AuditFilterQuery = z.infer<typeof auditFilterQuerySchema>;
export type AuditListQueryParams = z.infer<typeof auditListQuerySchema>;

const eventSchema = z.object({
  id: z.uuid(),
  platformUserId: z.uuid().nullable(),
  tenantId: z.uuid().nullable(),
  action: z.string(),
  /** Secret fields are already redacted. details.actor: staff, system or unknown. */
  details: z.record(z.string(), z.unknown()),
  requestId: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

export const auditPageResponseSchema = z.object({
  /** Newest first. */
  events: z.array(eventSchema),
  /** Pass as cursor for the next page; null when there are no more events. */
  nextCursor: z.uuid().nullable(),
});

export const auditVerifyResponseSchema = z.object({
  ok: z.boolean(),
  /** Rows found unbroken, from the first: all of them when ok. */
  rowsChecked: z.int(),
  /** The first broken row; null when ok. */
  firstBadRowId: z.uuid().nullable(),
  /** link: a row was removed, added or moved there. content: the row was changed. */
  problem: z.enum(["link", "content"]).nullable(),
  /** The newest row's hash, to compare with a copy kept elsewhere; null when broken or empty. */
  latestHash: z.string().nullable(),
});

export type AuditVerifyResponse = z.infer<typeof auditVerifyResponseSchema>;
