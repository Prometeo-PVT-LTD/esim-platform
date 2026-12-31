# Permissions

Decides what each staff member may do. One permission = one action; the 50 codes and which
of the 4 roles (owner, operator, support, billing) hold each one are in
`permission-codes.ts`. The database is seeded with the same list by the migration
`20261221000000_platform_permissions`, and an integration test keeps the two in step.

## How a request is checked

Every request passes these checks, in this order:

1. **Office IP** (`../auth/office-ip.middleware.ts`): the client IP must be in
   `ADMIN_ALLOWED_IPS`. Applies to every path except `GET /health`. See "The office IP"
   below.
2. **Origin** (`core/http/origin-check.middleware.ts`): `POST`, `PUT`, `PATCH` and `DELETE`
   must come from `ADMIN_APP_ORIGIN`.
3. **Access guard** (`access.guard.ts`), which runs before every route:
   1. A route that declares no access is refused. (The API does not even start with one;
      see below.)
   2. `@Public()`: let through.
   3. Otherwise a valid `platform_access` cookie and **one database read**: the session is
      open and within its 12 hours, the user is active, the role's permission codes as they
      are right now, and when the session last confirmed a 2FA code. Fails with 401
      `{"message":"Not signed in"}`.
   4. `@SignedIn()`: let through.
   5. `@RequirePermission(code)`: `authorize()` in `authorize.ts`, the one policy check:
      - the role does not hold the code: 403 `forbidden`, audited as `permission.denied`
      - the code is marked MFA and no 2FA code was confirmed in the last 5 minutes: 403
        `mfa_required` (not audited: it is the normal prompt)
      - otherwise allowed

Permissions are never in the token and never cached between requests. Changing someone's
role, or disabling them, takes effect on their very next request.

## Protecting a route

Every route declares exactly one of these. The permission is a `PermissionCode`: a typed
string that is not in `permission-codes.ts` does not compile.

```ts
import { Public, RequirePermission, SignedIn } from "../permissions/access.decorators.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";

@Controller("tenants")
export class TenantsController {
  @Get()
  @RequirePermission("tenant.view")
  list(@CurrentStaff() staff: StaffPrincipal) {
    // staff.userId, staff.sessionId, staff.role, staff.permissions, staff.mfaVerifiedAt
  }

  @Post(":id/suspend")
  @RequirePermission("tenant.suspend") // marked MFA: needs a fresh 2FA code too
  suspend() {}
}
```

| Decorator | Who may call it | Use it for |
|---|---|---|
| `@Public()` | Anyone (the office IP check still applies) | Health, sign-in, refresh, sign-out, setup links |
| `@SignedIn()` | Any signed-in staff member, whatever their role | `GET /auth/me`, `POST /auth/mfa` |
| `@RequirePermission(code)` | A signed-in staff member whose role holds the code | Everything else |

- **Each decorator also writes the Swagger docs:** the cookie, the 401, the 403 with the
  code's name, and `x-access` or `x-permission` and `x-requires-mfa` on the route.
- **One route, one action, one code.** If a route seems to need two codes, it is two
  actions: split it. The one exception is `POST /tenants`: one form that creates the tenant and
  its Yesim connection. It declares `tenant.create`, and its service checks the others with
  `authorize()` before anything is saved, with the same answers and audit row as the guard.
- **Scope is not covered here.** "May this person see *this* tenant or session?" (for
  example operators ending only their own break-glass sessions) is checked in the service,
  and the answer for something outside the person's scope is 404, not 403.
- **Never** use a typed string, `@UseGuards()` or your own check instead.

### What catches a forgotten declaration

- **The API does not start:** `RouteDeclarationCheck` lists every route at startup and
  stops with "These routes declare no access…", naming each one.
- **A unit test fails:** `test/route-declarations.test.ts` lists every route of the API with
  its declaration. When you add a route, add its line to that list; reviewers then see the
  new route and its permission in the diff.
- **A second declaration** on the same route is an error as soon as the file loads.

Test-only controllers need a declaration too (usually `@Public()`).

## Actions marked MFA

20 codes need an extra 2FA prompt, such as `tenant.delete`, `tenant.suspend`,
`invoice.void`, `platform_user.create` and the four `platform_account.*` codes (your own
password, 2FA app and passkeys). The list is `requiresMfa` in `permission-codes.ts`; the
migration `20261230000000_account_security_mfa` marked the `platform_account.*` codes. The
flow in the admin app:

1. `GET /auth/me` returns `permissions: [{ code, requiresMfa }]` and `mfaVerifiedUntil`
   (a time, or null).
2. Before an action whose code has `requiresMfa`, if `mfaVerifiedUntil` is null or past,
   ask for a code and send `POST /auth/mfa { code }` (204), or use a passkey instead
   (`POST /auth/mfa/passkey/options`, then `POST /auth/mfa/passkey { response }`).
3. Do the action. It is allowed until 5 minutes after the code was confirmed, for this
   session only.
4. If the action still answers 403 `mfa_required` (the 5 minutes ran out meanwhile), ask
   for a code again and retry.

`POST /auth/mfa` follows the sign-in code rules: each code works once (the code used to
sign in too), and wrong codes count toward the account lock (5, which also ends the
session) and the per-IP limit (shared with sign-in); a failed passkey counts the same way.
A correct code does not reset the
failed-attempt count; only a full sign-in does. Signing in does not count as a confirmed
code. Details are in `../auth/README.md`.

## The office IP

The admin app is limited to the office IP from day one.

- `ADMIN_ALLOWED_IPS`: addresses and CIDR ranges, IPv4 or IPv6, comma-separated. Required
  outside development. With `APP_ENV=development` and an empty list, the check is off.
- The client IP is the one A01 works out: `X-Forwarded-For` is believed only from
  `TRUSTED_PROXIES` (the admin app), and only its right-most address counts. A made-up
  header gets nobody in.
- Outside the list: 403 with the same body as a missing permission, and an
  `auth.ip_denied` row (IP, method, user agent) at most once per IP per 15 minutes. The
  path is not recorded: it can hold a setup link's token.
- `GET /health` is open to every address, for the admin app's and the container's health
  checks.
- `localhost` can be `::1` (IPv6) or `127.0.0.1`: they are different addresses here.

## Errors

| Status | Body | When |
|---|---|---|
| 401 | `{"message":"Not signed in"}` | No valid session (the older A01 shape) |
| 403 | `{"error":{"code":"forbidden","message":"You do not have access to this"}}` | The role lacks the permission, or the IP is outside the office list |
| 403 | `{"error":{"code":"mfa_required","message":"Confirm this action with a 2FA code first"}}` | The permission is held, but no fresh 2FA code |

## Audit

| Action | When | Details |
|---|---|---|
| `permission.denied` | A role lacks the permission a route needs | `permission`, `method`, `route` (the route pattern such as `/tenants/:id`, never the real path, query string or body), `ip`, `userAgent` |
| `auth.ip_denied` | A request from outside the office list | `method`, `ip`, `userAgent` (once per IP per 15 minutes) |

## Trying it on your own machine

The simplest way to see a 403 is a second account: invite one with `POST /staff/invites`
(see `../staff/README.md`), for example with the `billing` role, finish its setup link, sign
in as it and call `GET /audit`. Without a second account, sign in as the owner and change
the owner's role for a moment. Run in the platform database:

```sql
UPDATE platform_user SET role_id = (SELECT id FROM platform_role WHERE code = 'support') WHERE username = 'owner';
```

`GET /audit` with the same cookies now answers 403 `forbidden`, and a `permission.denied`
row appears, because permissions are read on every request. Change it back:

```sql
UPDATE platform_user SET role_id = (SELECT id FROM platform_role WHERE code = 'owner') WHERE username = 'owner';
```

## Files

| File | What |
|---|---|
| `permission-codes.ts` | The 50 codes, their MFA marks and the roles that hold them |
| `access.decorators.ts` | `@Public()`, `@SignedIn()`, `@RequirePermission()` |
| `access.guard.ts` | The check before every route |
| `authorize.ts` | The policy check and the 5-minute MFA rule |
| `access-errors.ts` | The 403 bodies |
| `route-declarations.ts` | Lists every route; the startup check |
