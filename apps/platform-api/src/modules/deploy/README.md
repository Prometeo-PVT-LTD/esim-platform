# Deploy

Runs tenant containers.

Will contain:

- starting, upgrading and removing a tenant's web, API and worker containers with Podman
- running the `migrate` command of the tenant image
- the record of each tenant's deployed version

The provisioning module decides when these happen. This module only carries them out.

Only the worker loads this module, because it controls Podman and creates tenant databases.

Built so far:

- `podman/`: `PodmanClient`, a small client for Podman's REST API on a Unix socket. It
  never runs the `podman` command or a shell. It works with Podman 4.9.3 (the version in
  CI) and later. Errors name the action and the resource, never a request body or Podman's
  own text.
- `database/`: `TenantDatabase` creates and drops a tenant's database and user, both named
  `tenant_<slug>`. Both actions can be repeated. The password is saved in the tenant's
  `db-url` secret first, and Postgres only gets a SCRAM verifier. The user's comment holds
  the tenant id; a user or database that is not marked as the tenant's is never changed. A
  tenant can connect only to its own database, but can see the names of the others, as in
  any Postgres server.
- `deploy-adapter.ts`: the `DeployAdapter` interface that other modules use. Inject
  `DEPLOY_ADAPTER`. It writes no audit rows: its callers do, with what it returns, which
  never holds a secret value. `fake-deploy-adapter.ts` is a fake for tests.
- `podman-deploy-adapter.ts`: the real one. `start` creates `strata-<slug>-api` and
  `strata-<slug>-worker` and waits until the API is healthy and both keep running without a
  restart. If that fails, the containers stay, so their logs can be read. `runMigrate` runs
  the image's migrate command in a one-off container with only the `db-url` secret.
  `recreateContainers` replaces the containers, for a changed secret, another version or
  other settings; the tenant is offline in between. `cleanUp` removes the containers, the
  database, its user and the secrets, and refuses if the tenant was ever live.
- `tenant-services.ts`: the list of a tenant's containers. To add web, add an entry.
- `image-version.ts`: allows `v1.2.3` or a 7-character commit hash, and `dev` or `latest`
  only when `APP_ENV` is `development`.
- `removal-guard.ts`: allows removing something only for a tenant whose deployment is
  `provisioning` or `failed` and was never live (`provisioned_at` is empty).

The server is the `tenant-postgres` service in `infra/compose.yaml`. On its first start,
`infra/tenant-postgres/init.sh` creates `strata_provisioner`, the login the worker uses, which
is not a superuser. A server set up another way needs the same steps as that script.

The settings are in `src/core/config/deploy-config.ts`: `PODMAN_SOCKET`,
`TENANT_API_IMAGE`, `TENANT_NETWORK`, `TENANT_DB_HOST`, `TENANT_DB_PORT` and
`TENANT_DB_ADMIN_URL_FILE`. Set all of them or none. With none, the worker starts and every
deploy action fails with a clear message. With only some, the worker stops and names the
missing ones.

## Left for later tasks

The first two are decided but not built. The full rules are in Development Reference 5.2.

- **New-tenant form (P0-A09):** `platform-api` sends the Yesim token and SFTP login straight
  to the worker over a private Unix socket that only those two share, with its own key
  (`WORKER_CALL_KEY_FILE`). Only the worker writes them to Podman. The job is created after
  the worker confirms, and it carries the names of secrets, never their values.
- **Pushing limits to a tenant (P0-A06):** runs as a worker job, because only the worker can
  read the tenant's service key.
- **Restoring a backup:** the restore script must stop the worker, restore, and start the worker
  with `SECRET_CLEANUP_PAUSED=true` until someone confirms that the list of tenants is complete.
- **A record of each started form (P0-A09):** save one in the database before its secrets are
  stored, and let the clean-up delete only secrets that have one. Secrets that a restored
  backup does not know about are then kept.
- **The worker on a server:** it needs Podman's socket and must join `TENANT_NETWORK`, as in
  `infra/compose.yaml`. The two extra settings there (`label=disable` and `keep-id`) are for
  local use only, so a server needs its own way to give the worker the socket. Give it 60
  seconds to stop.
- **Order of the steps (P0-A09):** run the migrate command before `start`. The tenant app
  stops at startup while a migration is missing, so starting first always fails.
- **After a server restart:** the containers have the restart policy `always`, but Podman
  only starts them again if its `podman-restart` service is turned on for that user.
- **Private images:** no setting holds a registry login yet. The image must be on the
  machine already, or be one the Podman user can download.
- **Shared network:** all tenants are on one network, so they can reach each other's API
  port. Only the service key and the login protect it.
