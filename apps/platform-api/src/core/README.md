# Core

Shared building blocks every module uses. Built so far:

- `config/`: reads and checks the plain settings (`APP_ENV`, `PORT`, `ADMIN_ALLOWED_IPS`)
  at startup. Any module can inject the read-only result with the `PLATFORM_CONFIG`
  token. On a local machine, `local-env.ts` also loads the repo-root `.env` (never when
  `NODE_ENV` is `production`, and never over a variable that is already set).
  `deploy-config.ts` holds the settings for deploying tenants, which only the worker reads.
- `secrets/`: the `SecretStore` interface (`get`, `put`, `rotate`, `delete`, all
  asynchronous; secrets are referred to by name only) and `FileSecretStore`, which reads
  the platform's own secrets from the files named by their `*_FILE` variables (Podman
  secrets under `/run/secrets`). It is read-only: `put`, `rotate` and `delete` reject.
  It checks that both signing keys are Ed25519 private keys and differ, and that the
  encryption key is 32 bytes. Any module can inject it with the `SECRET_STORE` token.
  Values are never logged, printed or put in error messages. The store that writes tenant
  secrets is in `src/modules/secrets`.
- `startup.ts`: loads the settings and secrets once, before Nest starts, and stops the
  process with one message listing every problem by variable name.
- `database/`: the Prisma client (`PrismaService`). Its URL comes from the SecretStore
  (`DATABASE_URL`); it connects on the first query.
- `queue/`: the job queue (pg-boss, in the `pgboss` schema of the platform database).
  `QueueSender.send(tx, queue, message)` saves a message in the caller's transaction, so it
  is sent together with the change or not at all. A message holds ids only, never a secret.
  The worker connects at startup and creates the queue's tables; it stops if it cannot. The
  API only sends: it connects on its first message, and fails with a clear error if the
  worker has never run on this database. To add a queue, add it to `queues.ts`, and start
  the new worker before the new API. A queue with the policy `singleton` runs one message at
  a time per key (`SendOptions.key`); the others wait, and none is refused or dropped.
  `QueueWorker.work` handles messages and `QueueWorker.schedule` sends them at set times, in
  the worker only. pg-boss saves what a handler
  throws, so it is only ever given a code, never the error itself.
- `error-code.ts`: a short, safe name for an unknown error, whose message may hold secrets.
- `unexpected-error.ts`: what may be logged about an unexpected error: its code or class and
  its stack frames, never its message.
- `public-address.ts`: is this address, or this host name, on the public internet? For every
  server that staff can type in, so that nobody can point the platform at its own network.
- `ssh-private-key.ts`: can this private key be used for SFTP? If not, a fixed text says why.
- `http/`: checks of the client's address, the Origin header, bodies and queries, and error
  answers. An error answer or a log line never holds anything the caller sent:
  - `safe-error.filter.ts` handles every error of every route. It passes an error on only if
    its body is `{ error: { code, message } }` or the older `{ message }`. Any other error,
    such as Nest's own for broken JSON or an unknown URL, keeps its status and gets a fixed
    text.
  - `invalid-input.ts` makes the list of problems for every body and query check. It names
    fields we know; an unknown one is only called "Unknown field".
- `request-id.ts`: gives every request an id. A valid `X-Request-Id` (1 to 200 visible
  ASCII characters) is kept, otherwise a new UUID is made. The id is returned in the same
  response header. Controllers get it with the `@RequestId()` parameter and pass it on to
  the audit writer.

`APP_ENV` decides the safety checks for a live server (such as a non-empty
`ADMIN_ALLOWED_IPS`); `NODE_ENV` only decides whether the local `.env` is loaded.
