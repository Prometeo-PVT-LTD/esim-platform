// Platform permission codes (Permissions, Part B3).
//
// This is the single list used by the authorization check and the admin app.
// The migration 20261221000000_platform_permissions seeds the same codes,
// flags and role links into the database, 20261230000000_account_security_mfa marks
// the four own-account codes MFA, and 20261231000000_create_tenant adds
// plan.internal.assign; an integration test keeps the list and the database in step. One permission = one action.

export const PLATFORM_ROLES = ["owner", "operator", "support", "billing"] as const;

export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export interface PermissionDefinition {
  readonly code: string;
  readonly description: string;
  /** The action needs an extra 2FA or passkey prompt. */
  readonly requiresMfa: boolean;
  readonly roles: readonly PlatformRole[];
}

export const PERMISSIONS = [
  // Platform staff
  {
    code: "platform_user.view",
    description: "See platform staff",
    requiresMfa: false,
    roles: ["owner", "operator"],
  },
  {
    code: "platform_user.create",
    description: "Invite a new platform staff member",
    requiresMfa: true,
    roles: ["owner"],
  },
  {
    code: "platform_user.update",
    description: "Edit a staff member's name and email",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "platform_user.role.change",
    description: "Change a staff member's role",
    requiresMfa: true,
    roles: ["owner"],
  },
  {
    code: "platform_user.disable",
    description: "Disable a staff member (ends sessions and break-glass)",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "platform_user.enable",
    description: "Re-enable a disabled staff member",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "platform_user.unlock",
    description: "Unlock a locked staff member",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "platform_account.password.change",
    description: "Change own password",
    requiresMfa: true,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "platform_account.2fa.update",
    description: "Set up or reset own 2FA",
    requiresMfa: true,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "platform_account.passkey.add",
    description: "Add a passkey to own account",
    requiresMfa: true,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "platform_account.passkey.remove",
    description: "Remove a passkey from own account",
    requiresMfa: true,
    roles: ["owner", "operator", "support", "billing"],
  },

  // Tenants
  {
    code: "tenant.view",
    description: "List tenants with plan, status, deployment and usage snapshot (no business data)",
    requiresMfa: false,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "tenant.create",
    description: "Create a tenant and start provisioning",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },
  {
    code: "tenant.update",
    description: "Edit a tenant's details",
    requiresMfa: false,
    roles: ["owner", "operator"],
  },
  {
    code: "tenant.suspend",
    description: "Suspend a tenant",
    requiresMfa: true,
    roles: ["owner", "operator", "billing"],
  },
  {
    code: "tenant.resume",
    description: "Resume a suspended tenant",
    requiresMfa: true,
    roles: ["owner", "operator", "billing"],
  },
  {
    code: "tenant.delete",
    description: "Back up, export and delete a tenant (cannot be undone)",
    requiresMfa: true,
    roles: ["owner"],
  },
  {
    code: "tenant_limit.update",
    description: "Change a tenant's limits and features (custom deal)",
    requiresMfa: false,
    roles: ["owner", "operator", "billing"],
  },

  // Plans
  {
    code: "plan.view",
    description: "See subscription plans",
    requiresMfa: false,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "plan.create",
    description: "Create a plan",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "plan.update",
    description: "Change a plan's price, limits or features (new tenants only)",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "plan.retire",
    description: "Retire a plan",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "plan.internal.assign",
    description: "Put a new tenant on the internal plan",
    requiresMfa: true,
    roles: ["owner"],
  },

  // Subscriptions and invoices
  {
    code: "subscription.view",
    description: "See a tenant's subscriptions",
    requiresMfa: false,
    roles: ["owner", "operator", "support", "billing"],
  },
  {
    code: "subscription.start",
    description: "Start a subscription (trial or paid)",
    requiresMfa: false,
    roles: ["owner", "operator", "billing"],
  },
  {
    code: "subscription.change_plan",
    description: "Move a tenant to another plan",
    requiresMfa: false,
    roles: ["owner", "operator", "billing"],
  },
  {
    code: "subscription.cancel",
    description: "Cancel a subscription",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "invoice.view",
    description: "See subscription invoices",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "invoice.issue",
    description: "Issue an invoice",
    requiresMfa: false,
    roles: ["owner", "billing"],
  },
  {
    code: "invoice.mark_paid",
    description: "Mark an invoice as paid",
    requiresMfa: true,
    roles: ["owner", "billing"],
  },
  {
    code: "invoice.void",
    description: "Void an invoice",
    requiresMfa: true,
    roles: ["owner", "billing"],
  },

  // Server space and provisioning
  {
    code: "deployment.view",
    description: "See a tenant's server, database, domain and schema version",
    requiresMfa: false,
    roles: ["owner", "operator", "support"],
  },
  {
    code: "tenant.onboarding_request.generate",
    description:
      "Generate the Yesim onboarding request (our IP, webhook URLs, CDR settings) for a new tenant",
    requiresMfa: false,
    roles: ["owner", "operator"],
  },
  {
    code: "provisioning.view",
    description: "See provisioning jobs and logs",
    requiresMfa: false,
    roles: ["owner", "operator", "support"],
  },
  {
    code: "provisioning.resume",
    description: "Resume a failed or waiting provisioning job after a fix",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },
  {
    code: "provisioning.cancel",
    description: "Cancel a provisioning job and clean up anything half-created",
    requiresMfa: true,
    roles: ["owner"],
  },
  {
    code: "provisioning.migrate",
    description: "Run a schema migration for a tenant",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },
  {
    code: "provisioning.backup",
    description: "Run a backup for a tenant",
    requiresMfa: false,
    roles: ["owner", "operator"],
  },
  {
    code: "provisioning.export",
    description: "Export a tenant's data",
    requiresMfa: true,
    roles: ["owner"],
  },

  // Yesim connections
  {
    code: "yesim_connection.view",
    description: "See a tenant's Yesim connection status (never the token)",
    requiresMfa: false,
    roles: ["owner", "operator", "support"],
  },
  {
    code: "yesim_connection.create",
    description: "Set up a tenant's Yesim connection",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },
  {
    code: "yesim_connection.token.rotate",
    description: "Replace a tenant's Yesim token",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },
  {
    code: "yesim_connection.cdr_access.update",
    description: "Set or change a tenant's SFTP CDR access",
    requiresMfa: true,
    roles: ["owner", "operator"],
  },

  // Access to tenant data
  {
    code: "break_glass.start",
    description: "Open a break-glass session for one tenant or org (ticket, reason, time limit)",
    requiresMfa: false,
    roles: ["owner", "operator", "support"],
  },
  {
    code: "break_glass.end",
    description: "End own break-glass session early",
    requiresMfa: false,
    roles: ["owner", "operator", "support"],
  },
  {
    code: "break_glass.end_any",
    description: "End anyone's break-glass session",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "break_glass.view_all",
    description: "See every break-glass session across tenants",
    requiresMfa: false,
    roles: ["owner"],
  },

  // Audit
  {
    code: "platform_audit.view",
    description: "See the platform audit log",
    requiresMfa: false,
    roles: ["owner", "operator"],
  },
  {
    code: "platform_audit.export",
    description: "Export the platform audit log",
    requiresMfa: false,
    roles: ["owner"],
  },
  {
    code: "platform_audit.verify",
    description: "Run the hash-chain check on audit logs",
    requiresMfa: false,
    roles: ["owner"],
  },
] as const satisfies readonly PermissionDefinition[];

export type PermissionCode = (typeof PERMISSIONS)[number]["code"];

/** The permission codes a role holds, in list order. */
export function permissionCodesForRole(role: PlatformRole): PermissionCode[] {
  return PERMISSIONS.filter((p) => (p.roles as readonly PlatformRole[]).includes(role)).map(
    (p) => p.code,
  );
}
