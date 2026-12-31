-- P0-A09: create-tenant workflow.

-- ---------------------------------------------------------------------------
-- tenant: a tenant cancelled before go-live frees its slug
-- ---------------------------------------------------------------------------

-- Set when the cancel clean-up has finished. The old row keeps its slug, for history.
ALTER TABLE "tenant" ADD COLUMN "slug_released_at" TIMESTAMPTZ(6);
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_slug_released_check"
  CHECK (slug_released_at IS NULL OR status = 'cancelled');

-- The slug is unique only among tenants that still hold it.
DROP INDEX "tenant_slug_key";
CREATE UNIQUE INDEX "tenant_slug_key" ON "tenant"("slug") WHERE (slug_released_at IS NULL);

-- ---------------------------------------------------------------------------
-- tenant_form_submission: one row per new-tenant form, saved before its secrets are stored
-- ---------------------------------------------------------------------------

-- The clean-up of leftover secrets deletes only secrets that have a row here and no tenant.
CREATE TABLE "tenant_form_submission" (
  -- The planned tenant id. Not a foreign key: the tenant may never be created.
  "tenant_id" UUID NOT NULL,
  "slug" TEXT NOT NULL,
  "created_by" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Set when the tenant and its job were created.
  "completed_at" TIMESTAMPTZ(6),

  CONSTRAINT "tenant_form_submission_pkey" PRIMARY KEY ("tenant_id"),
  CONSTRAINT "tenant_form_submission_slug_format_check" CHECK (slug ~ '^[a-z][a-z0-9]{2,31}$')
);
CREATE INDEX "tenant_form_submission_created_by_idx" ON "tenant_form_submission"("created_by");
ALTER TABLE "tenant_form_submission" ADD CONSTRAINT "tenant_form_submission_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "platform_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- tenant_deployment: which calls to the tenant were sent
-- ---------------------------------------------------------------------------

-- Each is saved just before the first call and never cleared, because resuming a job clears
-- the step's attempts and times.
-- From the initial sync on, a token of another Yesim reseller is refused.
ALTER TABLE "tenant_deployment" ADD COLUMN "initial_sync_requested_at" TIMESTAMPTZ(6);
-- From go-live on, a cancel must ask the tenant first.
ALTER TABLE "tenant_deployment" ADD COLUMN "go_live_requested_at" TIMESTAMPTZ(6);

-- ---------------------------------------------------------------------------
-- yesim_connection: the SFTP server's host key
-- ---------------------------------------------------------------------------

-- Saved at the first successful check. A connection with another key is refused.
ALTER TABLE "yesim_connection" ADD COLUMN "sftp_host_key_fingerprint" TEXT;
ALTER TABLE "yesim_connection" ADD CONSTRAINT "yesim_connection_host_key_format_check"
  CHECK (sftp_host_key_fingerprint ~ '^SHA256:[A-Za-z0-9+/]{43}$');

-- ---------------------------------------------------------------------------
-- yesim_connection: replacements of the token or the SFTP login that are not finished
-- ---------------------------------------------------------------------------

-- Each is set before the worker stores the new secret, and cleared when everything is saved.
-- While one is set, the job cannot be resumed: the stored secret may not fit the saved details.
ALTER TABLE "yesim_connection" ADD COLUMN "token_change_pending_at" TIMESTAMPTZ(6);
ALTER TABLE "yesim_connection" ADD COLUMN "sftp_login_change_pending_at" TIMESTAMPTZ(6);

-- ---------------------------------------------------------------------------
-- subscription_plan: the internal plan of the platform's own tenant
-- ---------------------------------------------------------------------------

ALTER TABLE "subscription_plan" ADD COLUMN "is_internal" BOOLEAN NOT NULL DEFAULT false;
-- Always retired, so it is never sold.
ALTER TABLE "subscription_plan" ADD CONSTRAINT "subscription_plan_internal_check"
  CHECK (NOT is_internal OR status = 'retired');
-- Only one plan can be internal.
CREATE UNIQUE INDEX "subscription_plan_one_internal_key" ON "subscription_plan"("is_internal") WHERE (is_internal);

-- Price 0, no limits (null = unlimited), every feature on.
INSERT INTO "subscription_plan" (
  "code", "name", "description", "price", "billing_interval", "isolation_tier",
  "custom_branding", "custom_domain", "api_access", "status", "is_internal"
) VALUES (
  'INTERNAL', 'Internal', 'For the platform''s own tenant. Never sold.', 0, 'monthly',
  'dedicated_database', true, true, true, 'retired', true
);

-- ---------------------------------------------------------------------------
-- Permission to choose that plan: owner only, MFA. Keep in step with
-- src/modules/permissions/permission-codes.ts.
-- ---------------------------------------------------------------------------

INSERT INTO "platform_permission" ("code", "description", "requires_mfa") VALUES
  ('plan.internal.assign', 'Put a new tenant on the internal plan', true);

INSERT INTO "platform_role_permission" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "platform_role" r, "platform_permission" p
WHERE r."code" = 'owner' AND p."code" = 'plan.internal.assign';

-- Safety check: stop (and save nothing) if the totals are not as expected.
DO $$
DECLARE
  permission_count integer;
  mfa_count integer;
  link_count integer;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE "requires_mfa")
    INTO permission_count, mfa_count FROM "platform_permission";
  SELECT count(*) INTO link_count FROM "platform_role_permission";
  IF permission_count <> 50 OR mfa_count <> 20 OR link_count <> 110 THEN
    RAISE EXCEPTION 'expected 50 permission codes, 20 with MFA and 110 role links, found %, % and %',
      permission_count, mfa_count, link_count;
  END IF;
END;
$$;
