# esim-platform

The platform (control plane) for the eSIM system. Only our own staff use it. It manages
tenants, their plans and limits, and creates new tenants automatically.

Tenant code lives in the separate `esim-tenant` repo and is never copied here.

## What is in this repo

| Folder | What it is |
|---|---|
| `apps/platform-api` | The backend (NestJS): an HTTP API and a worker for provisioning jobs |
| `apps/platform-admin` | The staff website (Next.js) |
| `packages/contracts` | Shared types: the calls made to a tenant, and the tenant's environment variable names |
| `packages/config` | Shared TypeScript, ESLint and Prettier settings |
| `infra` | The compose file and Containerfiles (Podman only) |

## Ports

| Service | Address |
|---|---|
| platform-admin | http://localhost:3100 |
| platform-api | http://localhost:5000 |
| API documentation (Swagger) | http://localhost:5000/docs |
| Postgres (platform) | localhost:5433 |
| Postgres (tenant databases) | localhost:5435 |

## Settings and secrets

**Plain settings** come from the environment. On your own machine they are read from the
repo-root `.env` (copy `.env.example`); the containers get them from `infra/compose.yaml`.

| Variable | What it is |
|---|---|
| `APP_ENV` | `production` or `development`. Unset means `production`, so the safety checks apply |
| `PORT` | Port of the API. Default 5000 |
| `ADMIN_ALLOWED_IPS` | IP addresses or CIDR ranges allowed to use the admin app, comma-separated. Empty is allowed only when `APP_ENV` is `development` (the check is then off) |
| `TENANT_BASE_DOMAIN` | API only. The domain under which new tenants get their address, `<slug>.<domain>`; `localhost` on your own machine. Not set: new tenants cannot be created |

**Secrets** are never in `.env`, the code or the database. Each one is a file, and its
`*_FILE` variable holds the file's path. Locally the files live in `.secrets/` in the repo
root, which git and the image build both ignore.

| Variable | File in `.secrets/` | What it holds |
|---|---|---|
| `DATABASE_URL_FILE` | `database_url.local` (your machine), `database_url` (containers) | The platform database URL |
| `STAFF_JWT_SIGNING_KEY_FILE` | `staff_jwt_signing_key.pem` | Ed25519 private key (PEM) that signs staff login tokens |
| `SUPPORT_TOKEN_SIGNING_KEY_FILE` | `support_token_signing_key.pem` | A **different** Ed25519 private key that signs break-glass support tokens. Tenants get its public key |
| `ENCRYPTION_KEY_FILE` | `encryption_key` | 32 random bytes in base64, for encrypting values such as TOTP secrets |
| `WORKER_CALL_KEY_FILE` | `worker_call_key` | 32 random bytes in hex: the API proves itself with it when it calls the worker (see "Calls from the API to the worker") |
| `TENANT_DB_ADMIN_URL_FILE` | `tenant_db_admin_url.local` (your machine), `tenant_db_admin_url` (containers) | Worker only: the login that creates tenant databases (see "Deploying tenants") |

Two more files, `tenant_db_superuser_password` and `tenant_db_provisioner_password`, are read
only by the `tenant-postgres` container, when it first starts.

Create them with the script, after setting `PLATFORM_DB_USER`, `PLATFORM_DB_PASSWORD` and
`PLATFORM_DB_NAME` in `.env`:

```bash
sh scripts/dev-secrets.sh
```

It creates only the files that are missing and prints their names, never the values.
Running it again changes nothing. To replace a file, delete it first and run the script
again. It needs Node and `openssl`.

At startup the API and the worker check every setting and secret: each file must exist and
not be empty, both keys must be Ed25519 private keys and must differ, and the encryption
key must be exactly 32 bytes. If anything is wrong they stop with a list of the variable
names to fix. Secret values are never printed or logged.

### Deploying tenants

Only the worker deploys tenants, so only the worker reads these. Set all six or none. With
none, the worker starts but every deploy fails with a clear message. With only some, it
stops and names the missing ones.

| Variable | What it is | Local value |
|---|---|---|
| `PODMAN_SOCKET` | Path of Podman's API socket | macOS: `podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}'` |
| `TENANT_API_IMAGE` | The tenant API image, without a version | `localhost/esim-tenant-api` |
| `TENANT_NETWORK` | The Podman network of the tenant containers and their database server | `strata-tenants` |
| `TENANT_DB_HOST`, `TENANT_DB_PORT` | The tenant database server, as the tenant containers see it | `tenant-postgres`, `5432` |
| `TENANT_DB_ADMIN_URL_FILE` | File with the URL the worker uses for that server | `.secrets/tenant_db_admin_url.local` |

In compose these are set in `infra/compose.yaml`, for `platform-worker` only. It also joins the
`strata-tenants` network. Only the socket's path comes from `.env`, because it differs per
machine: `COMPOSE_PODMAN_SOCKET`. Find it with the command below, and leave out `unix://`:

```bash
podman info --format '{{.Host.RemoteSocket.Path}}'
```

On macOS this is a path inside the Podman machine, so it differs from `PODMAN_SOCKET`.

Whoever can use the Podman socket can control every container of that user. Never give it to
the API or the admin app.

**Local compose only:** `platform-worker` has two extra settings, because it cannot open the
socket without both. Never copy them to a server or to another service.

| Setting | Why |
|---|---|
| `security_opt: label=disable` | SELinux in the Podman machine blocks the socket for containers |
| `userns_mode: keep-id:uid=1000,gid=1000` | The socket belongs to the user who runs Podman. This makes that user the container's own user |

The worker still runs as a non-root user (`node`, 1000) and is never `privileged`.

Tenant databases live in their own server, the `tenant-postgres` service:

```bash
sh scripts/dev-secrets.sh
podman-compose --env-file .env -f infra/compose.yaml up -d tenant-postgres
```

How deploys work is in `apps/platform-api/src/modules/deploy/README.md`.

### Calls from the API to the worker

Only the worker may write tenant secrets to Podman. So the API sends the secrets of the
new-tenant form (Yesim token, SFTP login) straight to the worker, over a Unix socket that only
those two share. Set both of these on the API and the worker, with the same values, or none:

| Variable | What it is |
|---|---|
| `WORKER_CALL_SOCKET` | Path of the socket. The worker creates it |
| `WORKER_CALL_KEY_FILE` | File with the key. Used for nothing else |

In compose both are set. The socket is in the volume `worker-calls`, which the API can only
read. Never give that volume to another service. Without the two settings both apps start, but
the form cannot store its secrets.

Only one worker can use the socket. A second one stops at startup and says that another worker
already answers. More is in `apps/platform-api/src/modules/worker-calls/README.md`.

### Clean-up of leftover secrets

When staff start the new-tenant form but never finish it, its secrets (Yesim token, SFTP login)
stay behind in Podman. Every hour the worker can delete such leftovers: secrets older than 24
hours that belong to a recorded form, and whose tenant is not in the database and has no
containers.

**This is paused by default.** It runs only when `SECRET_CLEANUP_PAUSED` is exactly `false`:

| Value | What happens |
|---|---|
| missing, empty or `true` | Paused: nothing is deleted. The worker logs a warning at every start |
| `false` | The clean-up runs every hour |
| anything else | The worker stops at startup, so a typing mistake is noticed |

Set it in `.env`; compose passes it to the worker. After a change, restart the worker:
`podman-compose --env-file .env -f infra/compose.yaml up -d platform-worker` (or stop and start
`dev:worker`).

On your own machine, leave it paused. On a server where the new-tenant form is used, turn it
on, or the secrets of unfinished forms stay there.

The exact rules are in `apps/platform-api/src/modules/maintenance/README.md`.

### Before you restore a database backup

> **If the clean-up is on, set `SECRET_CLEANUP_PAUSED=true` first, or tenant secrets can be
> deleted for good.**

Tenants created after the backup are missing from it, so their secrets look like leftovers.

1. Set `SECRET_CLEANUP_PAUSED=true` and restart the worker. Its log must say that the clean-up
   is paused.
2. Restore the backup.
3. When every tenant whose secrets you need is in the database again, set it back to `false`
   and restart the worker.

`db:reset` needs none of this. The worker never deletes a secret that is older than the
database, so secrets from before a reset are kept. Its log names them, so you can remove the
ones you do not need.

## Run it without containers

You need Node 22.23.5 and pnpm 12.26.0, a filled-in `.env` and the files in `.secrets/`
(see "Settings and secrets" above). The database must be running and migrated:

```bash
pnpm install
pnpm --filter @esim-platform/contracts build
podman-compose --env-file .env -f infra/compose.yaml up -d postgres
pnpm --filter @esim-platform/platform-api db:migrate
pnpm dev
```

This starts the API and the website. To start the worker too:

```bash
pnpm --filter @esim-platform/platform-api dev:worker
```

The worker uses `packages/contracts` in its built form. The `build` command above makes it, and
`pnpm dev` keeps it up to date. On macOS this worker cannot reach tenant containers, so it cannot
send them limits, suspend or resume: use the worker container for that.

## Run it with Podman

First time only: install Podman from https://podman.io, then set it up.

```bash
pip3 install --user podman-compose
podman machine init        # macOS and Windows only
podman machine start       # macOS and Windows only
```

If `podman-compose` is not found, add the folder pip installed it into to your `PATH`. On macOS
with the built-in Python that is `$HOME/Library/Python/3.9/bin`.

Always use `podman-compose`, with the dash. `podman compose` can hand the work to Docker
Compose, which gives the containers other names and does not know the ones you already have.

Then, from the root of the repo:

```bash
cp .env.example .env       # then set PLATFORM_DB_PASSWORD and COMPOSE_PODMAN_SOCKET in .env
sh scripts/dev-secrets.sh  # creates the files in .secrets/
podman-compose --env-file .env -f infra/compose.yaml up --build -d
```

**Always use `up -d`.** The API and the worker wait for the database to be healthy only
with `up -d`: `podman-compose` 1.6 ignores that wait when `up` runs attached.

This starts five containers: `postgres`, `tenant-postgres`, `platform-api`, `platform-worker` and
`platform-admin`. The API and the worker use the same image; only the start command differs.
Each secret file is mounted into them under `/run/secrets/`.

After an update, run `sh scripts/dev-secrets.sh` again: it adds the files that are new and
changes nothing else. Start the new worker before the new API: the worker creates new queues. Until
then, changing a tenant's limits, suspending and resuming answer 503 and save nothing.

If a file in `.secrets/` is missing, Podman stops with an error such as
`statfs .../.secrets/encryption_key: no such file or directory`. Run
`sh scripts/dev-secrets.sh` and start again.

Stop `pnpm dev` first, because both use the same ports.

The compose network has a fixed address range (the API trusts only the admin container's
address). If you started the containers before that was added, run `down` once, then
`up` again, so the network is created anew. `down` without `-v` keeps the database.

Check that it works:

```bash
curl http://localhost:5000/health        # {"status":"ok"}
curl http://localhost:3100/api/health    # the same answer, through the website
podman-compose --env-file .env -f infra/compose.yaml exec postgres pg_isready
podman logs esim-platform_platform-worker_1   # "Worker started."
```

Stop it:

```bash
podman-compose --env-file .env -f infra/compose.yaml down
```

The worker first finishes the provisioning steps it is running, so this can take up to a
minute. If you stop it without compose, give it that time: `podman stop -t 60 <container>`.
Without `-t` Podman kills it after 10 seconds. No work is lost then: the step runs again when
the worker starts.

The database is kept between runs. To delete it as well, add `-v` to the `down` command.

## Database

The platform database schema lives in `apps/platform-api/prisma/`:

- `schema.prisma`: the 20 platform tables
- `migrations/`: the SQL that builds the database, applied in order

Prisma reads the database URL from the file named by `DATABASE_URL_FILE` in the root
`.env` (`.secrets/database_url.local`, port 5433: the Postgres from compose). CI sets
`DATABASE_URL` directly instead. Start Postgres first:

```bash
podman-compose --env-file .env -f infra/compose.yaml up -d postgres
```

Then, from `apps/platform-api`:

```bash
pnpm db:migrate         # apply all migrations to the local database
pnpm db:reset           # wipe the local database and rebuild it from all migrations (asks first)
pnpm test:integration   # build a throwaway database from all migrations and test it
pnpm migrate:check      # fail if the migrations and schema.prisma differ
```

**Before you restore a backup, check that the clean-up of secrets is paused:** see
"Before you restore a database backup" above.

`db:reset` only runs against `127.0.0.1` or `localhost` on port 5433, so it can never wipe a database on a server, and Prisma asks for confirmation before it wipes anything. It refuses to run while a plain `DATABASE_URL` is set. The integration tests create and drop their own database and never touch the local data.

The deploy tests also need Podman's API and are skipped without it. They use random names
starting with `strata-test` and remove only those. From the root of the repo:

```bash
PODMAN_SOCKET=$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}') \
  pnpm turbo run test:integration
```

To change the schema: edit `schema.prisma`, then run `pnpm exec prisma migrate dev --name <short-name>` to create a new migration. Never edit a migration that has already been merged.

## First owner

Platform staff sign in with a password, then a 2FA code or a passkey. To create the first owner, run this
in the API container; it prints a setup link (valid once, for 24 hours) to open in the
admin app:

```bash
podman exec esim-platform_platform-api_1 node dist/create-owner.js --email owner@example.com --username owner --name "Owner Name"
```

Without containers, run `node apps/platform-api/dist/create-owner.js …` from the root of the
repo while `pnpm dev` is running (it compiles `dist` already). Do not run `pnpm build` at
the same time: it empties `dist` and stops `pnpm dev`.

If the owner never finished setting up, `--renew-link` prints a new link.

After that, the owner invites everyone else from the Staff page in the admin app, which
shows a setup link of the same kind, once (it calls `POST /staff/invites`). Where to read more:

| Topic | README |
|---|---|
| Sign-in, sessions, passkeys, your own password and 2FA reset, the client IP | `apps/platform-api/src/modules/auth/README.md` |
| Staff: invites, role changes, disable, enable, unlock | `apps/platform-api/src/modules/staff/README.md` |
| How routes are protected: permissions, the extra 2FA prompt, the office IP | `apps/platform-api/src/modules/permissions/README.md` |

## Audit log

Every audit event holds the hash of the event before it, so a change to the log can be
found. To check the whole log, run this in the worker container:

```bash
podman exec esim-platform_platform-worker_1 node dist/audit-verify.js
```

Or without containers, from the root of the repo:

```bash
pnpm --filter "@esim-platform/platform-api..." build
node apps/platform-api/dist/audit-verify.js
```

| Exit code | Meaning | Prints |
|---|---|---|
| 0 | The log is good | The latest hash |
| 1 | The log is broken | The first broken row's position and id |
| 2 | The check could not run | A short reason |

It only reads, needs only `DATABASE_URL_FILE`, and never prints the details of an event.
Staff can also list, export and check the log over HTTP (`GET /audit`, `GET /audit/export`,
`POST /audit/verify`), each with its own permission. How to write events, and the
endpoints, are in `apps/platform-api/src/modules/audit/README.md`.

## Checks

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm format        # fixes the formatting
```

Every pull request into `dev` or `main` also runs integration tests, the migration check, a secret scan, a dependency audit and a forbidden-terms check (see `BRANCHING.md`).

## Rules

- Never commit secrets. `.env` and `.secrets/` are ignored by git; only `.env.example` is committed.
- The database stores only the names of secrets, never their values.
- API documentation is in Swagger. Document every new endpoint there.
