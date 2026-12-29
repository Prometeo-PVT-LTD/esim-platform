# Secrets

The store for **tenant secrets**, which the platform writes and manages: each tenant's
Yesim token, SFTP login, database credentials and service key.

Built so far:

- `podman-secret-store.ts`: a `SecretStore` (the interface in
  `src/core/secrets/secret-store.ts`) that keeps one tenant's secrets in Podman. Inject
  `TENANT_SECRETS` and call `forTenant(tenant)`. `put` fails if the secret exists, `get` and
  `rotate` fail if it does not, and `delete` can be repeated.
- `tenant-ref.ts`: `TenantRef` checks a tenant's id and slug before they are used in any
  name, and holds the labels `strata.managed` and `strata.tenant-id`. A secret with the
  right name but other labels is never read, changed or removed.
- `secret-names.ts`: the purposes, and the names `strata-<slug>-<purpose>`, for example
  `strata-demo-db-url`.
- `tenant-secret-values.ts`: `TenantSecretValues.ensure(tenant)` creates the service key, its
  hash, the JWT signing key and the platform's public key. It can be repeated.
- `fake-secret-store.ts`: the same store in memory, for tests.

After `rotate`, running containers keep the old value until they are recreated.

The platform's **own** secrets (its database URL, signing keys and encryption key) are not
here: `src/core/secrets` reads them, read-only, from files at startup.

The database holds only the name of a secret (`*_secret_ref`), never its value. Secret
values are never logged.

Only the worker loads this module, so only the worker reads and writes tenant secrets.

Decided but not built: how `platform-api` hands over the secrets from the new-tenant form
(P0-A09). See "Left for later tasks" in `src/modules/deploy/README.md`. The worker job that
deletes leftover secrets is in `src/modules/maintenance`.
