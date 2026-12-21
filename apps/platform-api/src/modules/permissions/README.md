# Permissions

Decides what each staff member may do.

Built so far:

- `permission-codes.ts`: the 49 platform permission codes, which of them need an extra
  2FA or passkey prompt, and which of the 4 roles (owner, operator, support, billing)
  hold each one. The database is seeded with the same list by the migration
  `20261221000000_platform_permissions`.

Still to come:

- the check that runs before every action
