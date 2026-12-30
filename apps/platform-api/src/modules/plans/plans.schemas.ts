import { z } from "zod";
import { lineSchema, textSchema } from "../../core/http/text-schema.js";
import { INTERNAL_PLAN_CODE } from "./internal-plan.js";

// Query, body and response shapes of the /plans endpoints. Strict: unknown fields are
// refused (422).

/** The largest value of a Postgres integer column. */
const INT_MAX = 2_147_483_647;
const TRIAL_DAYS_MAX = 365;

const limit = z.int().min(0).max(INT_MAX).nullable().describe("null = unlimited");

/** EUR as text, never a JSON number; always with 6 decimals once read. */
const price = z
  .string()
  .regex(/^(0|[1-9]\d{0,11})(\.\d{1,6})?$/, "Must be an amount as text, such as 199.00")
  .transform((value) => {
    const [whole, decimals = ""] = value.split(".");
    return `${whole}.${decimals.padEnd(6, "0")}`;
  });

const code = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,31}$/, "Must be 2 to 32 capital letters, digits or _, e.g. PRO")
  .refine((value) => value !== INTERNAL_PLAN_CODE, "This code is reserved");

/** What a staff member can change. No defaults here: in an update, missing = unchanged. */
const editable = {
  name: lineSchema(100),
  description: textSchema(2000).nullable(),
  price,
  billingInterval: z.enum(["monthly", "yearly"]),
  isolationTier: z.enum(["dedicated_server", "dedicated_database"]),
  trialDays: z.int().min(0).max(TRIAL_DAYS_MAX).nullable(),
  maxSubResellers: limit,
  maxEsims: limit,
  maxUsers: limit,
  maxPackageTemplates: limit,
  maxStorageGb: limit,
  customBranding: z.boolean(),
  customDomain: z.boolean(),
  apiAccess: z.boolean(),
};

/** The limits must be given, so that "unlimited" is always chosen and never forgotten. */
export const planCreateSchema = z.strictObject({
  ...editable,
  code,
  description: editable.description.default(null),
  trialDays: editable.trialDays.default(null),
  customBranding: editable.customBranding.default(false),
  customDomain: editable.customDomain.default(false),
  apiAccess: editable.apiAccess.default(false),
});
export type PlanCreate = z.infer<typeof planCreateSchema>;

export const planUpdateSchema = z.strictObject(editable).partial();
export type PlanUpdate = z.infer<typeof planUpdateSchema>;

const status = z.enum(["active", "retired"]);

export const planListQuerySchema = z.strictObject({ status: status.optional() });
export type PlanListQuery = z.infer<typeof planListQuerySchema>;

export const planResponseSchema = z.object({
  id: z.uuid(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  /** With 6 decimals, e.g. "199.000000". */
  price: z.string(),
  currency: z.literal("EUR"),
  billingInterval: editable.billingInterval,
  isolationTier: editable.isolationTier,
  trialDays: z.int().nullable(),
  maxSubResellers: limit,
  maxEsims: limit,
  maxUsers: limit,
  maxPackageTemplates: limit,
  maxStorageGb: limit,
  customBranding: z.boolean(),
  customDomain: z.boolean(),
  apiAccess: z.boolean(),
  status,
  createdAt: z.iso.datetime(),
});

export const planListResponseSchema = z.object({
  /** Oldest first. Not paged: there are only a few plans. */
  plans: z.array(planResponseSchema),
});
