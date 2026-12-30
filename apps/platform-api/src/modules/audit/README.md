# Audit

The platform audit log: the `platform_audit_event` table. Rows are only ever added; a
database trigger refuses UPDATE, DELETE and TRUNCATE.

## Writing an event

Import `AuditModule` and inject `AuditWriter`:

```ts
await this.prisma.$transaction(async (tx) => {
  const before = await tx.tenant.findUniqueOrThrow({ where: { id } });
  const after = await tx.tenant.update({ where: { id }, data: { name } });
  await this.audit.append(tx, {
    actor: { type: "staff", userId },
    tenantId: id,
    action: "tenant.update",
    requestId, // from the @RequestId() controller parameter
    details: { before: { name: before.name }, after: { name: after.name } },
  });
});
```

- `append(tx, event)` saves the event together with the change, or not at all. Call it
  last: other audit writes wait until the transaction ends. Keep slow work, such as
  calling a tenant, outside the transaction. It must be Read Committed (the default).
- `appendAlone(event)` is for events that change nothing else, such as a refused request.

### The actor

The writer stores the type as `details.actor`; callers cannot set that field themselves.

| Type | When | `platform_user_id` |
|---|---|---|
| `staff` | A staff member caused it. Always use this when one can be identified | their id |
| `system` | Work the system does itself: provisioning steps, scheduled jobs | empty |
| `unknown` | A failed sign-in that matches no staff member | empty |

Provisioning steps use `system`, with `jobId` and `step` in the details.

### Details

- A field whose name contains `password`, `secret`, `token`, `key`, `totp`, `pin`, `puk`
  or `authorization` is stored as `"[redacted]"`, at every level. This also hides harmless
  names such as `step_key` or `mapping`, so choose other names for those.
- Only names are checked. Never pass raw error messages, headers or request bodies.
- Never store free text that staff write, such as notes or a description: it can hold
  anything, and a row can never be deleted. Record only that it changed. `changedValues`
  (`changed-values.ts`) makes the before and after values of a change and puts the names of
  free text fields in `textChanged`. A new free text field must be added to its caller's list.
- Dates and bigints become strings, and `undefined` becomes `null`. Turn a `Decimal` into
  a string first; anything else that is not plain JSON is refused.

## The hash chain

Each row's `hash` is the SHA-256 of the previous row's hash, a newline, and the row as JSON
with sorted keys (`audit-hash.ts`). Rows are written one at a time under a database lock,
each at least 1 ms after the one before, so the order of `created_at` is the order of the
chain. Changing the format would break every hash already stored.

`verifyAuditChain(prisma)` walks the chain and returns the latest hash or the first broken
row. The command `node dist/audit-verify.js` runs it (see the root README). The worker
runs the same function once a day (`src/modules/maintenance`).

It cannot see that the newest rows were removed, or that the whole chain was calculated
again. Only a copy of the latest hash kept outside the database shows that. Where to keep
it is not decided yet, so the command only prints it.

## Reading the log

`AuditService.list(query)` returns pages of events, newest first, filtered by staff member,
actor type, tenant, action (exact, or `actionPrefix` such as `tenant.`), request id and
time. It does not check permissions. `actionPrefix` is matched literally: `%` and `_` are
not wildcards.

### Over HTTP

`audit.controller.ts`, in `AuditHttpModule` (loaded by the API only, not the worker):

| Endpoint | Permission | Does |
|---|---|---|
| `GET /audit` | `platform_audit.view` | One page of events. Filters: `tenantId`, `platformUserId`, `action`, `actionPrefix`, `from` (included), `to` (not included). `limit` 1 to 100 (default 50); pass `nextCursor` as `cursor` for the next page |
| `GET /audit/export` | `platform_audit.export` | The same filters, as a CSV file. At most 10,000 rows: when more match, nothing is exported (422 `invalid_input`) and the filters must be narrowed. Audited as `platform_audit.exported`, with the filters and the row count |
| `POST /audit/verify` | `platform_audit.verify` | Runs `verifyAuditChain`: `{ ok, rowsChecked, firstBadRowId, problem, latestHash }`. Audited as `platform_audit.verified`, with the result |

- A wrong, unknown or repeated filter, or `from` not before `to`: 422
  `{"error":{"code":"invalid_input","details":{"problems":[…]}}}`.
- CSV columns: `id`, `created_at`, `action`, `actor`, `platform_user_id`, `tenant_id`,
  `request_id`, `details` (JSON, already redacted). A cell starting with `=`, `+`, `-`, `@`
  or a tab gets a leading `'`, so a spreadsheet never runs it as a formula.
