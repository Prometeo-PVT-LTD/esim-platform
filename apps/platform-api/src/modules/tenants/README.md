# Tenants

The companies that use the eSIM platform. The API loads this module; the worker loads only
the folder `worker/`.

## Endpoints

| Route | Permission | Audited as |
|---|---|---|
| `GET /tenants` (`status`, `search`, `limit`, `cursor`) | `tenant.view` | |
| `GET /tenants/:id` | `tenant.view` | |
| `POST /tenants` | `tenant.create` and `yesim_connection.create` (both MFA); the internal plan also `plan.internal.assign` (MFA) | `tenant.create`, `provisioning.start` |
| `PUT /tenants/:id/yesim-token` | `yesim_connection.token.rotate` (MFA) | `yesim_connection.token.rotate_requested`, `…_done` |
| `PUT /tenants/:id/sftp-login` | `yesim_connection.cdr_access.update` (MFA) | `yesim_connection.cdr_access.update_requested`, `…_done` |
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

## Creating a tenant

`POST /tenants` (`new-tenant.service.ts`) takes the form of Development Reference 5.1, saves the
tenant and creates the job that sets it up. The order matters:

1. Check the input, the second permission, the plan and the queue. Without a "create" workflow, the settings for calls
   to the worker, or `TENANT_BASE_DOMAIN`, the answer is 503. Nothing is saved until here.
2. Save the form (`tenant_form_submission`) on its own. If the rest fails, this record lets the
   clean-up delete the secrets that were left behind.
3. In one transaction: lock the slug, check that no tenant has it, let the worker store the
   secrets, save everything, write the audit rows. **The audit rows come last:** the worker may
   have to write one of its own meanwhile (see `src/modules/worker-calls/README.md`).

If step 3 fails, no tenant exists and the form can be sent again. It gets a new tenant id, and
the worker replaces the secrets that the first try left behind.

- The Yesim token and the SFTP login go only to the worker. They are never saved in the
  database, logged, audited or shown. The rows hold the names of the secrets.
- The slugs in `reserved-slugs.ts` are refused (422): they are for addresses of our own.
- The SFTP host must be on the public internet (`isPublicHost` in `src/core/public-address.ts`).
  Private addresses, other spellings of a number (`127.1`), names of one part such as
  `postgres`, and names ending in a dot are refused. The port is always 22. The form does not
  look the name up. **Whoever connects must:** look it up, check every address with
  `isPublicAddress`, and connect to the address that was checked, never by name again.
- The SFTP key is checked by `sshKeyProblem` (`src/core/ssh-private-key.ts`), with the parser of
  the SFTP connection (`ssh2`). It must be one complete private key without a passphrase: OpenSSH
  (ed25519, RSA, ECDSA) or the older `BEGIN RSA PRIVATE KEY`. `BEGIN PRIVATE KEY`
  and `BEGIN EC PRIVATE KEY` are always refused: the parser cannot read the first, and reads the
  second only from some programs. The answer then says how to convert the key.
  **Run that command on a copy: `ssh-keygen -p` changes the file itself.** The `ssh-keygen` of
  macOS cannot convert an ed25519 `BEGIN PRIVATE KEY`; the one of Linux can.
- The subscription is `active` without an end date, with the plan's price of that moment.
- Which plan was chosen is in the audit row, with `isInternal`.
- Everything that frees a slug must use `lockSlug` too.

**Until the "create" workflow is built (part 2 of P0-A09), this always answers 503.**

## Replacing the Yesim token or the SFTP login

When a check of the create job shows that one of them is wrong, staff send a new one
(`yesim-access.service.ts`) and then resume the job. The checks are those of the form.

- **Only while the create job is `failed` or `waiting_manual`**, no cancel is requested, the
  tenant never went live and `go_live_requested_at` is empty. Otherwise 409, with the reason.
- **Two transactions, each with the job locked:**
  1. `requested`: reset the steps that must run again, set `token_change_pending_at` or
     `sftp_login_change_pending_at`, write the first audit row.
  2. `done`: check everything once more, let the worker store the secret, save the new details,
     clear that column, write the second audit row.
- **While either column is set, resume answers 409** and says which one to send again. So after a
  crash or a 503 the job never runs with a secret that does not fit the saved details. Sending the
  same kind again finishes it; the other kind does not.
- **Cancel stays possible.** If its clean-up fails, resume tries that again, also while a column
  is set: nothing else could.
- **Two of the same kind at once:** the later request wins. The other one answers 409 and stores
  nothing, unless it had already finished.

| New | Runs again |
|---|---|
| Yesim token | `verify_yesim_api`, `verify_sftp`, and `deploy_runtime` if it had started |
| SFTP login | `verify_sftp`, and `deploy_runtime` if it had started |

- **Host key:** the saved fingerprint stays, also for another host, and a server with another key
  is refused. To accept a new key, confirm it with Yesim and send its exact fingerprint as
  `sftpHostKeyFingerprint`. The `done` row has the old and the new one (`hostFingerprint`).
- **Before the first connection** a fingerprint that is sent is saved as the expected one. If the
  server then shows another, the job waits for a person and both are audited. If none is sent,
  the key of the first successful connection is saved (`verify_sftp`, step 2.3).
- After a change between a password and a key, only the new one is left in Podman.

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
