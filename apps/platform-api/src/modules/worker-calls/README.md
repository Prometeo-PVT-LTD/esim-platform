# Worker calls

How `platform-api` gives the secrets of the new-tenant form, and later replacements of them, to the
worker, the only one that may write them to Podman (Development Reference 5.2). It is HTTP over a Unix socket that only
those two share, with one call: store or replace one secret.

| File | Loaded by | What it does |
|---|---|---|
| `worker-call.ts` | both | The address, the header and the shape of the call |
| `worker-call-client.ts` | the API | `storeFormSecret(request, requestId)`. Waits at most 10 seconds |
| `worker/worker-call-server.ts` | the worker | Opens the socket, checks the key, answers |
| `worker/form-secret-writer.ts` | the worker | Decides whether the secret may be written, and writes it |

## The call

`POST /form-secret` with the key in `X-Worker-Call-Key` and
`{ tenantId, slug, purpose, value }`. The purpose is `yesim-token`, `sftp-key` or
`sftp-password`; anything else is refused. The worker makes the secret's name itself. The
answer is `{ name, result, removed }`, without the value. It can be repeated.

A tenant has an SFTP key or a password, so storing one removes the other (`removed`).

| Status | When | Client error |
|---|---|---|
| 200 | Stored | |
| 401 | Wrong key. The body is not read | `worker_refused` |
| 400, 413 | Not the agreed shape, or more than 32 KB | `worker_refused` |
| 409 | The slug or the secret belongs to another tenant | `worker_conflict` |
| 503 | Podman or the database did not work | `worker_refused` |
| none | The worker is down, or gave no answer in 10 seconds | `worker_unreachable`, `worker_timeout` |

After `worker_timeout` the secret may still have been stored. Sending it again is safe.

## Rules

- **Nothing from a body is ever in an answer, a log or an audit row**, also when the JSON is
  broken. Every refusal has a fixed text.
- **Leftovers:** a secret of another tenant id is replaced only if no tenant row has that id and
  the slug has no containers. The worker audits it first, as `secret.orphan_replaced`.
- **The API writes its own audit rows after the call, never before it in the same transaction.**
  The audit log has one lock for the whole table, held until the transaction ends. The worker
  would wait for it, and the API for the worker.
- **One worker:** at startup the worker removes an old socket file only if nobody answers on it.
  If another worker answers, it stops.
- **The volume** (`worker-calls` in `infra/compose.yaml`) is for `platform-api` (read-only) and
  `platform-worker`. No tenant container ever gets it.
