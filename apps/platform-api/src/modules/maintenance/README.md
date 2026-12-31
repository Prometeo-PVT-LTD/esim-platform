# Maintenance

The jobs that run by the clock. Only the worker loads this module. The queue (pg-boss) starts
each run and gives it to one worker, however many there are.

- **Audit check** (`audit-check.ts`), every day at 03:00 UTC: checks the audit chain with the
  same function as the `audit-verify` command. If the chain is broken, it logs an error and
  writes `audit.chain_broken`. Neither says anything about the row; the command shows where it
  is. If no worker ran at 03:00, the check runs once when one starts.
- **Clean-up of leftover secrets** (`secret-cleanup.ts`), every hour at 15 minutes past: deletes
  secrets that an unfinished new-tenant form left behind (Development Reference 5.2). A secret
  is deleted only if all of this is true:
  - it is a `yesim-token`, `sftp-key` or `sftp-password` with our labels
  - its value was last stored more than 24 hours ago
  - a new-tenant form with the tenant id on its label and the same slug is recorded
    (`tenant_form_submission`)
  - no tenant row has the tenant id on its label, not even a deleted tenant's
  - its slug has no containers, running or stopped
  - it is newer than the database (the time of the first migration). After a reset no tenant is
    left in the database, so older secrets are kept and named in a warning on every run. Remove
    them by hand if nobody needs them

  The audit event `secret.cleanup` (name and tenant id) is written before the secret is
  deleted, so there is never a deletion without a record. If deleting fails, that is logged and
  the next run tries again, with a second event.

## Turning the clean-up on

It is paused unless `SECRET_CLEANUP_PAUSED` is exactly `false`, so forgetting the setting can
never delete a secret:

| `SECRET_CLEANUP_PAUSED` | Clean-up |
|---|---|
| missing, empty or `true` | Paused. The worker logs a warning at every start that says how to turn it on |
| `false` | On, if the deploy settings are set |
| anything else | The worker does not start |

Turn it on where the new-tenant form is used. While it is paused, the secrets of unfinished
forms stay in Podman.

**Pause it before you start the worker on a platform database restored from a backup.** Tenants
created after the backup are missing from it, and a restored backup keeps the old database's
date, so the last rule above does not protect their secrets. Turn it on again once the list of
tenants has been checked. A reset needs no pause, because of that last rule.
