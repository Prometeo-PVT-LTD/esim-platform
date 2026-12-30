# Tenants

The companies that use the eSIM platform. The API loads this module; the worker does not.

## Endpoints

| Route | Permission | Audited as |
|---|---|---|
| `GET /tenants` (`status`, `search`, `limit`, `cursor`) | `tenant.view` | |
| `GET /tenants/:id` | `tenant.view` | |
| `PATCH /tenants/:id` | `tenant.update` | `tenant.update` |
| `PATCH /tenants/:id/limits` | `tenant_limit.update` | `limit.update` |
| `POST /tenants/:id/suspend` | `tenant.suspend` (MFA) | `tenant.suspend` |
| `POST /tenants/:id/resume` | `tenant.resume` (MFA) | `tenant.resume` |

- The answer has the tenant's details, the plan of its current subscription, its limits, the
  newest usage numbers, and whether it is live. Server details need `deployment.view`, so
  they are not here. Secret names and the Yesim connection are never read.
- Deleted tenants are listed only with `status=deleted`.
- The slug can never change. A cancelled or deleted tenant cannot be changed (409).
- The tenant's own app gets the name and the owner's email once, when it is set up. A later
  change stays on the platform: the shared contract has no call for it.
- The audit row has the values before and after. Audit rows can never be deleted, so names,
  emails and notes that were changed stay in the audit log.

## Limits, suspend and resume

- Suspend works only from active or trial, resume only from suspended. Resume goes back to
  trial if the current subscription is a trial, otherwise to active.
- One transaction does everything, in this order: lock the tenant, lock its limits, change,
  put a message on the `tenant-limits` queue, write the audit row. If one part fails, nothing
  is saved or sent. Without the queue the answer is 503.
- `tenant_limit.updated_at` is what the tenant gets as `platformUpdatedAt`, and it ignores an
  older one. So each of these changes moves it forward (`nextUpdatedAt`): whole milliseconds,
  and always later than the old value, even if the clock is behind. Nothing else may move it.
- `tenant_limit.confirmed_updated_at` is the value the tenant last confirmed. The endpoints
  show it as `syncStatus`: `in_sync` or `waiting`, and null for a tenant that is not live yet,
  or is cancelled or deleted.

## Not built yet

- sending those changes to the tenant (P0-A06, step 4). A worker job does it, not the API,
  because only the worker can read the tenant's service key.

This module never reads a tenant's database. It uses the tenant's `/internal` endpoints only.
