-- Platform database: the 49 platform permission codes and each role's permissions
-- (Permissions, Part B3). Data only: no table or column changes.
-- Written by hand. Keep in step with src/modules/permissions/permission-codes.ts;
-- the integration test permissions.int.test.ts checks that both match.

-- ---------------------------------------------------------------------------
-- Permission codes. requires_mfa = the action needs an extra 2FA or passkey prompt.
-- ---------------------------------------------------------------------------

INSERT INTO "platform_permission" ("code", "description", "requires_mfa") VALUES
  ('platform_user.view',                 'See platform staff', false),
  ('platform_user.create',               'Invite a new platform staff member', true),
  ('platform_user.update',               'Edit a staff member''s name and email', false),
  ('platform_user.role.change',          'Change a staff member''s role', true),
  ('platform_user.disable',              'Disable a staff member (ends sessions and break-glass)', false),
  ('platform_user.enable',               'Re-enable a disabled staff member', false),
  ('platform_user.unlock',               'Unlock a locked staff member', false),
  ('platform_account.password.change',   'Change own password', false),
  ('platform_account.2fa.update',        'Set up or reset own 2FA', false),
  ('platform_account.passkey.add',       'Add a passkey to own account', false),
  ('platform_account.passkey.remove',    'Remove a passkey from own account', false),
  ('tenant.view',                        'List tenants with plan, status, deployment and usage snapshot (no business data)', false),
  ('tenant.create',                      'Create a tenant and start provisioning', true),
  ('tenant.update',                      'Edit a tenant''s details', false),
  ('tenant.suspend',                     'Suspend a tenant', true),
  ('tenant.resume',                      'Resume a suspended tenant', true),
  ('tenant.delete',                      'Back up, export and delete a tenant (cannot be undone)', true),
  ('tenant_limit.update',                'Change a tenant''s limits and features (custom deal)', false),
  ('plan.view',                          'See subscription plans', false),
  ('plan.create',                        'Create a plan', false),
  ('plan.update',                        'Change a plan''s price, limits or features (new tenants only)', false),
  ('plan.retire',                        'Retire a plan', false),
  ('subscription.view',                  'See a tenant''s subscriptions', false),
  ('subscription.start',                 'Start a subscription (trial or paid)', false),
  ('subscription.change_plan',           'Move a tenant to another plan', false),
  ('subscription.cancel',                'Cancel a subscription', false),
  ('invoice.view',                       'See subscription invoices', false),
  ('invoice.issue',                      'Issue an invoice', false),
  ('invoice.mark_paid',                  'Mark an invoice as paid', true),
  ('invoice.void',                       'Void an invoice', true),
  ('deployment.view',                    'See a tenant''s server, database, domain and schema version', false),
  ('tenant.onboarding_request.generate', 'Generate the Yesim onboarding request (our IP, webhook URLs, CDR settings) for a new tenant', false),
  ('provisioning.view',                  'See provisioning jobs and logs', false),
  ('provisioning.resume',                'Resume a failed or waiting provisioning job after a fix', true),
  ('provisioning.cancel',                'Cancel a provisioning job and clean up anything half-created', true),
  ('provisioning.migrate',               'Run a schema migration for a tenant', true),
  ('provisioning.backup',                'Run a backup for a tenant', false),
  ('provisioning.export',                'Export a tenant''s data', true),
  ('yesim_connection.view',              'See a tenant''s Yesim connection status (never the token)', false),
  ('yesim_connection.create',            'Set up a tenant''s Yesim connection', true),
  ('yesim_connection.token.rotate',      'Replace a tenant''s Yesim token', true),
  ('yesim_connection.cdr_access.update', 'Set or change a tenant''s SFTP CDR access', true),
  ('break_glass.start',                  'Open a break-glass session for one tenant or org (ticket, reason, time limit)', false),
  ('break_glass.end',                    'End own break-glass session early', false),
  ('break_glass.end_any',                'End anyone''s break-glass session', false),
  ('break_glass.view_all',               'See every break-glass session across tenants', false),
  ('platform_audit.view',                'See the platform audit log', false),
  ('platform_audit.export',              'Export the platform audit log', false),
  ('platform_audit.verify',              'Run the hash-chain check on audit logs', false);

-- ---------------------------------------------------------------------------
-- Role permissions, joined by role code and permission code (no fixed ids).
-- owner 49, operator 28, support 12, billing 20: 109 in total.
-- ---------------------------------------------------------------------------

INSERT INTO "platform_role_permission" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM (VALUES
  -- owner (49)
  ('owner', 'platform_user.view'),
  ('owner', 'platform_user.create'),
  ('owner', 'platform_user.update'),
  ('owner', 'platform_user.role.change'),
  ('owner', 'platform_user.disable'),
  ('owner', 'platform_user.enable'),
  ('owner', 'platform_user.unlock'),
  ('owner', 'platform_account.password.change'),
  ('owner', 'platform_account.2fa.update'),
  ('owner', 'platform_account.passkey.add'),
  ('owner', 'platform_account.passkey.remove'),
  ('owner', 'tenant.view'),
  ('owner', 'tenant.create'),
  ('owner', 'tenant.update'),
  ('owner', 'tenant.suspend'),
  ('owner', 'tenant.resume'),
  ('owner', 'tenant.delete'),
  ('owner', 'tenant_limit.update'),
  ('owner', 'plan.view'),
  ('owner', 'plan.create'),
  ('owner', 'plan.update'),
  ('owner', 'plan.retire'),
  ('owner', 'subscription.view'),
  ('owner', 'subscription.start'),
  ('owner', 'subscription.change_plan'),
  ('owner', 'subscription.cancel'),
  ('owner', 'invoice.view'),
  ('owner', 'invoice.issue'),
  ('owner', 'invoice.mark_paid'),
  ('owner', 'invoice.void'),
  ('owner', 'deployment.view'),
  ('owner', 'tenant.onboarding_request.generate'),
  ('owner', 'provisioning.view'),
  ('owner', 'provisioning.resume'),
  ('owner', 'provisioning.cancel'),
  ('owner', 'provisioning.migrate'),
  ('owner', 'provisioning.backup'),
  ('owner', 'provisioning.export'),
  ('owner', 'yesim_connection.view'),
  ('owner', 'yesim_connection.create'),
  ('owner', 'yesim_connection.token.rotate'),
  ('owner', 'yesim_connection.cdr_access.update'),
  ('owner', 'break_glass.start'),
  ('owner', 'break_glass.end'),
  ('owner', 'break_glass.end_any'),
  ('owner', 'break_glass.view_all'),
  ('owner', 'platform_audit.view'),
  ('owner', 'platform_audit.export'),
  ('owner', 'platform_audit.verify'),
  -- operator (28)
  ('operator', 'platform_user.view'),
  ('operator', 'platform_account.password.change'),
  ('operator', 'platform_account.2fa.update'),
  ('operator', 'platform_account.passkey.add'),
  ('operator', 'platform_account.passkey.remove'),
  ('operator', 'tenant.view'),
  ('operator', 'tenant.create'),
  ('operator', 'tenant.update'),
  ('operator', 'tenant.suspend'),
  ('operator', 'tenant.resume'),
  ('operator', 'tenant_limit.update'),
  ('operator', 'plan.view'),
  ('operator', 'subscription.view'),
  ('operator', 'subscription.start'),
  ('operator', 'subscription.change_plan'),
  ('operator', 'deployment.view'),
  ('operator', 'tenant.onboarding_request.generate'),
  ('operator', 'provisioning.view'),
  ('operator', 'provisioning.resume'),
  ('operator', 'provisioning.migrate'),
  ('operator', 'provisioning.backup'),
  ('operator', 'yesim_connection.view'),
  ('operator', 'yesim_connection.create'),
  ('operator', 'yesim_connection.token.rotate'),
  ('operator', 'yesim_connection.cdr_access.update'),
  ('operator', 'break_glass.start'),
  ('operator', 'break_glass.end'),
  ('operator', 'platform_audit.view'),
  -- support (12)
  ('support', 'platform_account.password.change'),
  ('support', 'platform_account.2fa.update'),
  ('support', 'platform_account.passkey.add'),
  ('support', 'platform_account.passkey.remove'),
  ('support', 'tenant.view'),
  ('support', 'plan.view'),
  ('support', 'subscription.view'),
  ('support', 'deployment.view'),
  ('support', 'provisioning.view'),
  ('support', 'yesim_connection.view'),
  ('support', 'break_glass.start'),
  ('support', 'break_glass.end'),
  -- billing (20)
  ('billing', 'platform_account.password.change'),
  ('billing', 'platform_account.2fa.update'),
  ('billing', 'platform_account.passkey.add'),
  ('billing', 'platform_account.passkey.remove'),
  ('billing', 'tenant.view'),
  ('billing', 'tenant.suspend'),
  ('billing', 'tenant.resume'),
  ('billing', 'tenant_limit.update'),
  ('billing', 'plan.view'),
  ('billing', 'plan.create'),
  ('billing', 'plan.update'),
  ('billing', 'plan.retire'),
  ('billing', 'subscription.view'),
  ('billing', 'subscription.start'),
  ('billing', 'subscription.change_plan'),
  ('billing', 'subscription.cancel'),
  ('billing', 'invoice.view'),
  ('billing', 'invoice.issue'),
  ('billing', 'invoice.mark_paid'),
  ('billing', 'invoice.void')
) AS g ("role_code", "permission_code")
JOIN "platform_role" r ON r."code" = g."role_code"
JOIN "platform_permission" p ON p."code" = g."permission_code";

-- ---------------------------------------------------------------------------
-- Safety check: stop (and save nothing) if any code or role failed to match.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  permission_count integer;
  link_count integer;
BEGIN
  SELECT count(*) INTO permission_count FROM "platform_permission";
  SELECT count(*) INTO link_count FROM "platform_role_permission";
  IF permission_count <> 49 OR link_count <> 109 THEN
    RAISE EXCEPTION 'platform permissions seed: expected 49 codes and 109 role links, found % and %',
      permission_count, link_count;
  END IF;
END;
$$;
