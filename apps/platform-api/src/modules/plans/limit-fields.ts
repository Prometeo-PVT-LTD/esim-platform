import { z } from "zod";

/** The largest value of a Postgres integer column. */
const INT_MAX = 2_147_483_647;

const limit = z.int().min(0).max(INT_MAX).nullable().describe("null = unlimited");

/** The limits and features a plan and a tenant both have. */
export const limitFields = {
  maxSubResellers: limit,
  maxEsims: limit,
  maxUsers: limit,
  maxPackageTemplates: limit,
  maxStorageGb: limit,
  customBranding: z.boolean(),
  customDomain: z.boolean(),
  apiAccess: z.boolean(),
};
