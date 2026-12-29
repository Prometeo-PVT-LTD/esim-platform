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

**Secrets** are never in `.env`, the code or the database. Each one is a file, and its
`*_FILE` variable holds the file's path. Locally the files live in `.secrets/` in the repo
root, which git and the image build both ignore.

| Variable | File in `.secrets/` | What it holds |
|---|---|---|
| `DATABASE_URL_FILE` | `database_url.local` (your machine), `database_url` (containers) | The platform database URL |
| `STAFF_JWT_SIGNING_KEY_FILE` | `staff_jwt_signing_key.pem` | Ed25519 private key (PEM) that signs staff login tokens |
| `SUPPORT_TOKEN_SIGNING_KEY_FILE` | `support_token_signing_key.pem` | A **different** Ed25519 private key that signs break-glass support tokens. Tenants get its public key |
| `ENCRYPTION_KEY_FILE` | `encryption_key` | 32 random bytes in base64, for encrypting values such as TOTP secrets |
| `TENANT_DB_ADMIN_URL_FILE` | `tenant_db_admin_url.local` | Worker only: the login that creates tenant databases (see "Deploying tenants") |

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

Whoever can use the Podman socket can control every container of that user. Never give it to
the API or the admin app. In compose the worker does not have it yet (P0-A08).

Tenant databases live in their own server, the `tenant-postgres` service:

```bash
sh scripts/dev-secrets.sh
podman compose --env-file .env -f infra/compose.yaml up -d tenant-postgres
```

How deploys work is in `apps/platform-api/src/modules/deploy/README.md`.

## Run it without containers

You need Node 22.23.5 and pnpm 12.26.0, a filled-in `.env` and the files in `.secrets/`
(see "Settings and secrets" above). The database must be running and migrated:

```bash
pnpm install
podman compose --env-file .env -f infra/compose.yaml up -d postgres
pnpm --filter @esim-platform/platform-api db:migrate
pnpm dev
```

This starts the API and the website. To start the worker too:

```bash
pnpm --filter @esim-platform/platform-api dev:worker
```

## Run it with Podman

First time only: install Podman from https://podman.io, then set it up.

```bash
pip3 install --user podman-compose
podman machine init        # macOS and Windows only
podman machine start       # macOS and Windows only
```

`podman compose` hands the work to another program. Make sure it uses `podman-compose`:

```bash
export PODMAN_COMPOSE_PROVIDER=podman-compose
```

If it says `podman-compose` is not found, add the folder pip installed it into to your `PATH`.
On macOS with the built-in Python that is `$HOME/Library/Python/3.9/bin`.

Then, from the root of the repo:

```bash
cp .env.example .env       # then set PLATFORM_DB_PASSWORD in .env
sh scripts/dev-secrets.sh  # creates the files in .secrets/
podman compose --env-file .env -f infra/compose.yaml up --build -d
```

**Always use `up -d`.** The API and the worker wait for the database to be healthy only
with `up -d`: `podman-compose` 1.6 ignores that wait when `up` runs attached.

This starts five containers: `postgres`, `tenant-postgres`, `platform-api`, `platform-worker` and
`platform-admin`. The API and the worker use the same image; only the start command differs.
Each secret file is mounted into them under `/run/secrets/`.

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
podman compose --env-file .env -f infra/compose.yaml exec postgres pg_isready
podman logs esim-platform_platform-worker_1   # "Worker started. No jobs are registered yet."
```

Stop it:

```bash
podman compose --env-file .env -f infra/compose.yaml down
```

The database is kept between runs. To delete it as well, add `-v` to the `down` command.

## Database

The platform database schema lives in `apps/platform-api/prisma/`:

- `schema.prisma`: the 19 platform tables
- `migrations/`: the SQL that builds the database, applied in order

Prisma reads the database URL from the file named by `DATABASE_URL_FILE` in the root
`.env` (`.secrets/database_url.local`, port 5433: the Postgres from compose). CI sets
`DATABASE_URL` directly instead. Start Postgres first:

```bash
podman compose --env-file .env -f infra/compose.yaml up -d postgres
```

Then, from `apps/platform-api`:

```bash
pnpm db:migrate         # apply all migrations to the local database
pnpm db:reset           # wipe the local database and rebuild it from all migrations (asks first)
pnpm test:integration   # build a throwaway database from all migrations and test it
pnpm migrate:check      # fail if the migrations and schema.prisma differ
```

`db:reset` only runs against `127.0.0.1` or `localhost` on port 5433, so it can never wipe a database on a server, and Prisma asks for confirmation before it wipes anything. It refuses to run while a plain `DATABASE_URL` is set. The integration tests create and drop their own database and never touch the local data.

The deploy tests also need Podman's API and are skipped without it. They use random names
starting with `strata-test` and remove only those. From the root of the repo:

```bash
PODMAN_SOCKET=$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}') \
  pnpm turbo run test:integration
```

To change the schema: edit `schema.prisma`, then run `pnpm exec prisma migrate dev --name <short-name>` to create a new migration. Never edit a migration that has already been merged.

## First owner

Platform staff sign in with a password and a 2FA code. To create the first owner, run this
in the API container; it prints a setup link (valid once, for 24 hours) to open in the
admin app:

```bash
podman exec esim-platform_platform-api_1 node dist/create-owner.js --email owner@example.com --username owner --name "Owner Name"
```

Without containers, run `node apps/platform-api/dist/create-owner.js …` from the root of the
repo while `pnpm dev` is running (it compiles `dist` already). Do not run `pnpm build` at
the same time: it empties `dist` and stops `pnpm dev`.

If the owner never finished setting up, `--renew-link` prints a new link. How sign-in,
sessions and the client IP work is in `apps/platform-api/src/modules/auth/README.md`; how
routes are protected (permissions, the extra 2FA prompt, the office IP) is in
`apps/platform-api/src/modules/permissions/README.md`.

## Audit log

Every audit event holds the hash of the event before it, so a change to the log can be
found. To check the whole log, run this in the worker container:

```bash
podman exec esim-platform_platform-worker_1 node dist/audit-verify.js
```

Or without containers, from the root of the repo:

```bash
pnpm --filter @esim-platform/platform-api build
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
