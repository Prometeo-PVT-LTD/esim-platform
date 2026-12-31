import { z } from "zod";
import {
  ProvisioningJobStatus,
  ProvisioningJobType,
  ProvisioningStepStatus,
} from "../../generated/prisma/enums.js";

// Query and response shapes of the provisioning job endpoints.

export const JOB_LIST_DEFAULT = 20;
export const JOB_LIST_MAX = 50;

export const jobListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(JOB_LIST_MAX).default(JOB_LIST_DEFAULT),
});
export type JobListQuery = z.infer<typeof jobListQuerySchema>;

const time = z.iso.datetime();

export const jobResponseSchema = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  type: z.enum(ProvisioningJobType),
  status: z.enum(ProvisioningJobStatus),
  /** The step that is running, or where the job stopped; null before the first and at the end. */
  currentStep: z.string().nullable(),
  createdAt: time,
  startedAt: time.nullable(),
  finishedAt: time.nullable(),
  /** When a staff member asked to cancel the job; null = nobody did. */
  cancelRequestedAt: time.nullable(),
  /** In the order they run. */
  steps: z.array(
    z.object({
      stepKey: z.string(),
      position: z.int(),
      status: z.enum(ProvisioningStepStatus),
      attempts: z.int(),
      startedAt: time.nullable(),
      finishedAt: time.nullable(),
      /** What went wrong in the last attempt, in our own words. */
      error: z.string().nullable(),
      /** What the step made: names and ids only. */
      output: z.record(z.string(), z.unknown()).nullable(),
    }),
  ),
});

export const jobListResponseSchema = z.object({
  /** Newest first. */
  jobs: z.array(jobResponseSchema),
});
