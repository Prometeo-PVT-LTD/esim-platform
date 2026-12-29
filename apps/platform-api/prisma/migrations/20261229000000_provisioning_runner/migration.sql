-- Provisioning workflow runner (P0-A08). Additive only.

-- When a staff member asked to cancel the job. The worker then stops after the current step
-- and runs the workflow's clean-up. Null = nobody asked.
ALTER TABLE "provisioning_job" ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(6);

-- A tenant has at most one job that is waiting, running or waiting for a person.
CREATE UNIQUE INDEX "provisioning_job_one_active_key" ON "provisioning_job"("tenant_id") WHERE (status = ANY (ARRAY['queued'::provisioning_job_status, 'running'::provisioning_job_status, 'waiting_manual'::provisioning_job_status]));
