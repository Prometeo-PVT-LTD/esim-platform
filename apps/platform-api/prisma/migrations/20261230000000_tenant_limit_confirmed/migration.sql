-- P0-A06: shows whether a limits change, suspend or resume has reached the tenant.
-- The updated_at value the tenant last confirmed. Null = never confirmed.
ALTER TABLE "tenant_limit" ADD COLUMN "confirmed_updated_at" TIMESTAMPTZ(6);
