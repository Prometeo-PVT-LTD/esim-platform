import { z } from "zod";
import { limitFields } from "../plans/limit-fields.js";
import { lineSchema, textSchema } from "../../core/http/text-schema.js";

// Query, body and response shapes of the /tenants endpoints. Strict: unknown fields are
// refused (422).

export const TENANT_PAGE_DEFAULT = 50;
export const TENANT_PAGE_MAX = 100;

const status = z.enum(["provisioning", "trial", "active", "suspended", "cancelled", "deleted"]);
const email = z.email().max(254);

export const tenantListQuerySchema = z.strictObject({
  status: status.optional(),
  search: lineSchema(100).optional(),
  limit: z.coerce.number().int().min(1).max(TENANT_PAGE_MAX).default(TENANT_PAGE_DEFAULT),
  /** The nextCursor of the page before. */
  cursor: z.uuid().optional(),
});
export type TenantListQuery = z.infer<typeof tenantListQuerySchema>;

/** Missing = unchanged. The slug is not here: it can never change. */
export const tenantUpdateSchema = z
  .strictObject({
    name: lineSchema(200),
    ownerName: lineSchema(200),
    ownerEmail: email,
    billingEmail: email.nullable(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/, "Must be a country code of 2 capital letters, e.g. LK")
      .nullable(),
    notes: textSchema(5000).nullable(),
  })
  .partial();
export type TenantUpdate = z.infer<typeof tenantUpdateSchema>;

/** Missing = unchanged; null = unlimited. */
export const tenantLimitsUpdateSchema = z.strictObject(limitFields).partial();
export type TenantLimitsUpdate = z.infer<typeof tenantLimitsUpdateSchema>;

const time = z.iso.datetime();

export const tenantResponseSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  slug: z.string(),
  status,
  ownerName: z.string(),
  ownerEmail: z.string(),
  billingEmail: z.string().nullable(),
  country: z.string().nullable(),
  notes: z.string().nullable(),
  createdAt: time,
  updatedAt: time,
  deletedAt: time.nullable(),
  /** The plan of the current subscription; null without one. */
  plan: z
    .object({
      id: z.uuid(),
      code: z.string(),
      name: z.string(),
      subscriptionStatus: z.enum(["trial", "active", "past_due"]),
    })
    .nullable(),
  limits: z
    .object({
      ...limitFields,
      /** True once edited away from the plan's limits. */
      isCustom: z.boolean(),
      updatedAt: time,
    })
    .nullable(),
  /**
   * Whether the newest limits and status (suspended or not) have reached the tenant's app.
   * null = nothing to reach: the tenant is not live yet, or is cancelled or deleted.
   */
  syncStatus: z.enum(["in_sync", "waiting"]).nullable(),
  /** Server details are not here: they need deployment.view. */
  deployment: z
    .object({
      status: z.enum(["provisioning", "ready", "failed", "suspended", "decommissioned"]),
      /** When the tenant went live; null = not yet. */
      provisionedAt: time.nullable(),
    })
    .nullable(),
  /** The newest usage numbers; null when none were taken yet. */
  usage: z
    .object({
      takenAt: time,
      subResellerCount: z.int(),
      agentCount: z.int(),
      esimCount: z.int(),
      userCount: z.int(),
      /** With 3 decimals, e.g. "12.500". */
      storageGb: z.string(),
    })
    .nullable(),
});

export const tenantPageResponseSchema = z.object({
  /** Newest first. */
  tenants: z.array(tenantResponseSchema),
  /** Pass as cursor for the next page; null when there are no more tenants. */
  nextCursor: z.uuid().nullable(),
});
