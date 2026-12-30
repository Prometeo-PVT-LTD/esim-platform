# Tenants

The companies that use the eSIM platform. The API loads this module; the worker loads only
the folder `worker/`.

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
- The audit row has the values before and after. Audit rows can never be deleted, so names and
  emails that were changed stay in the audit log. For `notes` it only says that they changed
  (`"textChanged": ["notes"]`), never the old or new text.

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

## Sending changes to the tenant

`worker/` is loaded by the worker only, because it reads the tenant's service key.

- `tenant-api-client.ts` calls a tenant's `/internal/v1` API at `strata-<slug>-api:5100`:
  10 seconds for the whole call, no redirects, and both directions checked against
  `@esim-platform/contracts`. Its errors hold a code, the route and the HTTP status only.
- `limits-push.ts` handles one message of the `tenant-limits` queue. The message has only the
  tenant's id; the newest values are read when it runs, in one SQL statement. The queue runs
  one push at a time per tenant and never drops a message. An extra one finds nothing to send.
- A push is confirmed only if the tenant answers with the `platformUpdatedAt` it was sent.
  Then `confirmed_updated_at` is saved, and audited as `tenant.limits_pushed`.
- **No connection, no answer in time, HTTP 5xx, or Podman is down:** tried again by the
  queue, 3 times with 30 seconds in between.
- **Anything else** (401, 409, 422, a missing key, an answer that breaks the contract, newer
  values at the tenant): somebody has to fix it. Logged, and audited as
  `tenant.limits_push_refused`, once per change.
- `limits-sweep.ts` runs every 10 minutes and sends again for every tenant that is waiting,
  also the refused ones, so they recover by themselves once fixed.
- A tenant that is not live yet (`tenant_deployment.provisioned_at` is empty) is skipped. The
  create-tenant workflow (P0-A09) sends its first limits with the bootstrap call. It must save
  that `platformUpdatedAt` as `confirmed_updated_at` when it sets `provisioned_at`.
- Without the deploy settings the worker takes no messages; they wait. A worker started with
  `pnpm dev:worker` on macOS cannot reach tenant containers. Use the worker container.

This module never reads a tenant's database. It uses the tenant's `/internal` endpoints only.
