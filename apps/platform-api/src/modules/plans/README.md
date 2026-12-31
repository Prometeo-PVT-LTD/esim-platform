# Plans

The plans we sell (`subscription_plan`). The limits of a plan are the defaults for new
tenants. The API loads this module; the worker does not.

## Endpoints

| Route | Permission | Audited as |
|---|---|---|
| `GET /plans` (`?status=active` or `retired`) | `plan.view` | |
| `GET /plans/:id` | `plan.view` | |
| `POST /plans` | `plan.create` | `plan.create` |
| `PATCH /plans/:id` | `plan.update` | `plan.update` |
| `POST /plans/:id/retire` | `plan.retire` | `plan.retire` |

- Changing a plan never changes `tenant_limit`, so existing tenants keep their limits.
- A plan's code and currency (EUR) cannot change. Prices are text with 6 decimals.
- Every limit must be given when a plan is created; `null` means unlimited. In a change, a
  missing field stays as it is. When nothing is different, nothing is saved or audited.
- A retired plan cannot be chosen for a new tenant, changed, or made active again. It is
  never deleted.
- The audit row has the plan's id and the values before and after, saved in the same
  transaction as the change. For `description` it only says that it was set or changed
  (`"textChanged": ["description"]`), never the text.

A subscription without `price_override` reads the plan's current price. The task that adds
subscriptions must copy the price when one starts, or a price change reaches old tenants.
`POST /tenants` does.

## Copying the limits to a new tenant

```ts
await copyPlanLimits(tx, { planId, tenantId, now: clock.now() });
```

Adds the tenant's `tenant_limit` row inside the caller's transaction. It throws
`PlanNotFoundError` or `PlanRetiredError`; let them undo the transaction. The plan is locked
until the transaction ends, so it cannot be retired in between.

`INTERNAL` is the plan of Enigma, the platform's own tenant. It is retired by design, so it is
never sold. Only code that creates that tenant passes `allowInternalPlan: true`, which accepts
this one plan and no other retired plan. Never set it from what a form sends. `POST /plans`
refuses the code; the create-tenant task (P0-A09) adds the plan in its migration.
