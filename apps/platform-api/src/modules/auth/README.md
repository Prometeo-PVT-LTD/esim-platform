# Auth

Staff sign-in for the platform: password plus a 2FA code or a passkey, then a session kept
in two cookies. Completely separate from tenant logins, with its own signing key.

The first owner is created with the `create-owner` command; everyone else is invited by
staff who hold `platform_user.create` (see `../staff/README.md`). Both use the same setup
link.

## Signing in

1. `POST /auth/sign-in` with `{ username, password }` returns `{ mfaToken }`.
2. `POST /auth/sign-in/code` with `{ mfaToken, code }` sets the cookies and returns
   `{ user: { id, name, role } }`. Or, with a passkey instead of the code, see "Passkeys"
   below.

A passkey never signs anyone in on its own: the password always comes first.

Every failure, for any reason, gets the same answer: 401 `{"message":"Sign-in failed"}`.
An unknown, invited, locked or disabled user still gets one full password check (against
a dummy hash with the same settings), so the time taken does not give the reason away.

| Rule | Value |
|---|---|
| Account lock | 5 failures (wrong passwords, wrong codes and failed passkeys count together, wherever they happen), then locked for 15 minutes. Signing in fully, with a code or a passkey, resets the count. The first attempt after the 15 minutes lifts the lock; an owner can lift it sooner (`POST /staff/{id}/unlock`) |
| Per-IP limit | 20 failures from one client IP in 15 minutes, then 429 with the same message |
| MFA token | 5 minutes, one per step 1. Used up by a correct code or passkey, or by the account locking. A wrong code or failed passkey leaves it usable. It stops working if the user is disabled, their password changes or their 2FA app is reset |
| 2FA code | 6 digits, 30 seconds, one step either side accepted. Each code works once: a step not later than the last accepted one is refused |
| Password | 12 to 128 characters, argon2id (`ARGON2_SETTINGS` in `password.ts`: 19 MiB, 2 passes, 1 lane) |

## Sessions and cookies

| Cookie | Holds | Lives |
|---|---|---|
| `platform_access` | An Ed25519 JWT signed with `STAFF_JWT_SIGNING_KEY` | 15 minutes |
| `platform_refresh` | `<session id>.<random>`; only a hash of the random part is stored | until the session ends |

Both are `HttpOnly; SameSite=Strict; Path=/`, and `Secure` everywhere except
`APP_ENV=development`.

- The access token holds only `sub` (user id), `sid` (session id), `typ: "staff"`,
  `iss: "platform"` and `aud: "platform-api"`, never permissions. `SUPPORT_TOKEN_SIGNING_KEY`
  is never used here.
- `POST /auth/refresh` replaces both tokens on the same session row. An old refresh token
  sent again ends the whole session (it may have been stolen).
- A session ends 12 hours after sign-in, or after 30 minutes without a refresh. Ended
  sessions get `revoked_at`. Locking or disabling an account revokes its sessions, and a
  user who is no longer active is refused on their very next request. Changing your
  password or resetting your 2FA app ends your other sessions.
- `POST /auth/sign-out` ends the session of the cookies sent (even if the access token has
  expired), deletes both cookies, and always answers 204.
- `GET /auth/me` returns `{ id, name, username, role, permissions, mfaVerifiedUntil }`.
  `permissions` is `[{ code, requiresMfa }]`, so the admin app can hide what the person
  cannot do and ask for a 2FA code before an action marked MFA. The API still checks every
  action itself.

### Your sessions

A signed-in staff member can see and end their **own** sessions (signed in, no permission
needed). Nobody can see or end someone else's here.

| Request | Does |
|---|---|
| `GET /auth/sessions` | `{ sessions: [{ id, createdAt, lastUsedAt, expiresAt, ip, userAgent, current }] }`, newest first. `current` marks the session making the request. Never a token or its hash |
| `DELETE /auth/sessions/{id}` | Ends one of your sessions (204). Its next request gets 401. Ending the current one also deletes its cookies, as sign-out does |
| `DELETE /auth/sessions?except=current` | Ends all your other sessions: 200 `{ "ended": n }`. Without `except=current`: 422 `invalid_input` |

- The list shows open sessions only, with the refresh's rule: not ended, within the 12
  hours, and used in the last 30 minutes. "All except current" ends exactly those, so
  `ended` matches what the list showed.
- `DELETE /auth/sessions/{id}` is safe to repeat: an own session already ended answers 204
  again, without a second audit row. It also ends an own session that is too idle to be
  listed.
- Someone else's session, an unknown id or text that is not an id: 404
  `{"error":{"code":"not_found","message":"Session not found"}}`, and nothing changes.
- Each session ended is audited as `auth.session.revoked` with `reason: by_self`, including
  the current one. `auth.signed_out` stays for `POST /auth/sign-out` only.
- Both DELETEs need the admin app's `Origin`, like every DELETE.

### Protecting an endpoint

Every route declares who may call it: `@Public()`, `@SignedIn()` or
`@RequirePermission(code)`. The access guard checks the token, then reads the database once:
the session is open and within its 12 hours, the user is active, and the role's permissions.
Without a valid session it answers 401 `{"message":"Not signed in"}`. How to protect a route,
and the office IP check, are in `../permissions/README.md`.

### The extra 2FA prompt

`POST /auth/mfa { code }` (signed in, no permission needed) is for the 19 actions marked MFA,
which answer 403 `mfa_required` until a code is confirmed. A passkey works instead of the
code: `POST /auth/mfa/passkey/options`, then `POST /auth/mfa/passkey { response }` (see
"Passkeys").

- A correct code sets `platform_session.mfa_verified_at`. Those actions are then allowed for
  5 minutes, in this session only. Answers 204.
- The rules are the sign-in code's: each code works once (the code used to sign in too);
  wrong codes count toward the account lock (5, which also ends the session) and the per-IP
  limit, shared with sign-in.
- A wrong or used code: 400 `{"error":{"code":"wrong_code"}}`. Over the per-IP limit: 429
  `{"error":{"code":"too_many_attempts"}}`, even for a correct code.
- A correct code does not reset the failed-attempt count, and signing in does not count as
  a confirmed code.

### The Origin check

Every `POST`, `PUT`, `PATCH` and `DELETE` on any route must carry an `Origin` header equal
to `ADMIN_APP_ORIGIN`; otherwise it gets 403. A request without `Origin` is refused too.
`GET` is not checked. With SameSite=Strict cookies, this keeps other websites from making
a signed-in browser act.

## Passkeys

A passkey (Touch ID, Windows Hello, a security key…) can be used **instead of the 2FA code**,
at sign-in and at the extra 2FA prompt. It never replaces the password, and the 2FA app
stays as the backup: there is no way to remove it.

| Request | Who | Does |
|---|---|---|
| `GET /auth/passkeys` | signed in | `{ passkeys: [{ id, name, createdAt, lastUsedAt, flaggedAt }] }`, oldest first. Never key material |
| `POST /auth/passkeys/options` | `platform_account.passkey.add` (MFA) | Options for `navigator.credentials.create()`. 409 `passkey_limit` at 10 passkeys |
| `POST /auth/passkeys { response, name }` | `platform_account.passkey.add` (MFA) | Saves it (201). `name` is 1 to 100 characters. 400 `passkey_failed` if the answer does not check out; 409 `passkey_exists` if it is already registered |
| `DELETE /auth/passkeys/{id}` | `platform_account.passkey.remove` (MFA) | Removes one of your own (204); any other id is 404. Removing your last one is allowed |
| `POST /auth/sign-in/passkey/options { mfaToken }` | public | Sign-in step 2, part 1: options for `navigator.credentials.get()`, for your own passkeys |
| `POST /auth/sign-in/passkey { mfaToken, response }` | public | Sign-in step 2, part 2: the same result as the code step (cookies and `{ user }`) |
| `POST /auth/mfa/passkey/options` | signed in | The extra 2FA prompt, part 1 |
| `POST /auth/mfa/passkey { response }` | signed in | The extra 2FA prompt, part 2: the same effect as `POST /auth/mfa` (204) |

- **Settings:** the relying party ID is the host of `ADMIN_APP_ORIGIN` and the origin is
  `ADMIN_APP_ORIGIN` itself. User verification (PIN or biometrics) is required, resident keys
  are preferred, attestation is `none`. The user handle is the staff id, never the username
  or email. Library: `@simplewebauthn/server` (pinned).
- **Challenges:** random, 5 minutes, work once (used up even when the answer fails), only
  their hash is kept. Each belongs to one person and one purpose (`register`, `sign_in`,
  `step_up`); a sign-in challenge is also tied to that sign-in's MFA token, and an extra-2FA
  challenge to the session. Asking for options again replaces the open one.
- **Failures** at sign-in and the extra 2FA prompt count exactly like a wrong code (account
  lock and per-IP limit). At sign-in the answer is the usual 401 "Sign-in failed" and the
  MFA token stays usable; at the extra prompt it is 400 `passkey_failed`. A refused
  registration is only audited, not counted.
- **The counter:** if both the saved and the new sign-in counter are above 0 and the new one
  is not greater, the passkey may have been copied. The attempt is refused and counted, the
  passkey gets `flaggedAt` (shown in the list) but stays registered for the person to
  remove. Devices that always report 0 are fine.
- **No passkey:** both options requests answer 409 `no_passkey`; use the code.

## Your password and 2FA app

Both need a 2FA code (or passkey) confirmed in the last 5 minutes. Either change ends your
**other** sessions (the one making the request stays signed in) and cancels your open MFA
tokens and passkey challenges.

| Request | Who | Does |
|---|---|---|
| `POST /auth/password { currentPassword, newPassword }` | `platform_account.password.change` (MFA) | Changes the password (204) |
| `POST /auth/2fa/reset` | `platform_account.2fa.update` (MFA) | A new 2FA secret: `{ otpauthUri, expiresAt }`, shown this once. The current app keeps working until you confirm |
| `POST /auth/2fa/reset/confirm { code }` | `platform_account.2fa.update` (MFA) | A code from the new secret swaps it in (204) |

- **Password:** the current one is always fully checked. A wrong one is 400
  `wrong_password` and counts toward the account lock and the per-IP limit (if it locks the
  account, this session ends too). The new one must be 12 to 128 characters, otherwise 400
  `password_rule`.
- **2FA reset:** the new secret waits, encrypted and in memory, for 5 minutes, and only the
  session that started it can confirm. Starting again replaces it. A wrong code is 400
  `wrong_code` and counts toward the per-IP limit only, not the account lock; the secret
  keeps waiting. Nothing started, another session, or the 5 minutes passed: 409
  `no_pending_reset`.
- Over the per-IP limit, both answer 429 `too_many_attempts`.

## The first owner

Run where the API runs, with the same settings and secret files:

```bash
podman exec esim-platform_platform-api_1 node dist/create-owner.js --email owner@example.com --username owner --name "Owner Name"
```

- It creates the owner as invited and prints `<ADMIN_APP_ORIGIN>/setup/<token>`. The link
  works once, for 24 hours. This is the only place the token is ever shown; only its hash
  is stored.
- It refuses while any owner is invited, active or locked.
- `--renew-link` (alone) prints a new link when the only owner never finished setting up.
  It ends the old link and clears an unfinished password and 2FA secret, so setup starts
  again from the password. Use it when the link expired or the QR code was lost.
- Exit codes: 0 done, 1 refused (with the reason), 2 could not run.

Invited staff (`../staff/README.md`) get the same kind of link and go through the same
setup. The rules for the username (3 to 50 characters: `a-z A-Z 0-9 . _ -`, starting with a
letter or digit, case-insensitive), name and email are in `staff-rules.ts`.

### The setup link

| Request | Does |
|---|---|
| `GET /auth/setup/{token}` | `{ username, name, step }`, where `step` is `password` or `code` |
| `POST /auth/setup/{token}/password` | Sets the password, only while none is set. Returns `{ otpauthUri }` for the QR code, this one time only |
| `POST /auth/setup/{token}/totp` | Checks the first code from the authenticator app. The account becomes active and the link is used up (204). The person then signs in normally |

An unknown, expired, revoked or used link gets one 404 answer:
`{"message":"This setup link is not valid"}`. Wrong setup codes count toward the per-IP
limit; the link itself is never locked.

## Audit

Every event goes through the `AuditWriter` (see `../audit/README.md`). Events caused by a
request carry its `X-Request-Id` and have `ip` and `userAgent` in the details. What a
person typed (username, password, code) and tokens are never recorded.

| Action | When | `platform_user_id` | Details |
|---|---|---|---|
| `auth.sign_in.succeeded` | The code step, or a passkey, completes a sign-in | the user | `sessionId`; `method: passkey` when a passkey was used |
| `auth.sign_in.failed` | The password step fails | the user, or empty when no staff member matches | `reason`: `unknown_user`, `wrong_password`, `locked`, `disabled`, `invited` |
| `auth.mfa.failed` | The code step fails, or a wrong code at `POST /auth/mfa` | the user, or empty for an unknown MFA token | `reason`: `wrong_code`, `mfa_token_invalid`, or the account's status if it changed after the password step. From `POST /auth/mfa`: `reason: wrong_code`, `purpose: step_up`. From a 2FA reset confirm: `reason: wrong_code`, `purpose: 2fa_reset` |
| `auth.mfa.verified` | A correct code at `POST /auth/mfa`, or a passkey at `POST /auth/mfa/passkey` | the user | `sessionId`; `method: passkey` when a passkey was used |
| `auth.locked` | A failure locks the account | the user | `failedLoginCount`, `lockedUntil` |
| `auth.session.revoked` | The system ends a session, or the user ends one of their own | the user | `sessionId`, `reason`: `reused`, `expired`, `idle`, `user_inactive`, `locked`; `by_self` when the user ended it from their session list; `disabled` (the actor is the staff member who disabled them); `password_changed` or `2fa_reset` for your other sessions |
| `auth.signed_out` | The person signs out of an open session | the user | `sessionId` |
| `auth.rate_limited` | An IP reaches the limit (once per IP per 15 minutes; sign-in, setup and `POST /auth/mfa` together) | empty | |
| `auth.ip_denied` | A request from outside `ADMIN_ALLOWED_IPS` (once per IP per 15 minutes) | empty | `method` |
| `permission.denied` | Written by the access guard: the role lacks the permission a route needs | the user | `permission`, `method`, `route` |
| `auth.owner.created` | `create-owner` (actor `system`, no request id) | empty | `userId` of the new owner |
| `auth.owner.link_renewed` | `create-owner --renew-link` (actor `system`, no request id) | empty | `userId`, `revokedInvites` |
| `auth.setup.completed` | The first 2FA code on the setup link | the user | `inviteId` |
| `auth.passkey.added` | A passkey is registered | the user | `credentialId`, `name` |
| `auth.passkey.removed` | A passkey is removed | the user | `credentialId`, `name` |
| `auth.passkey.failed` | A passkey answer is refused (registration is only audited; sign-in and the extra prompt also count) | the user | `step`: `register`, `sign_in`, `step_up`; `reason`: `challenge` (unknown, expired, used or someone else's) or `verification` |
| `auth.passkey.counter_mismatch` | A passkey's counter did not move forward (counted, and the passkey is flagged) | the user | `step`, `credentialId`, `name` |
| `auth.password.changed` | The password is changed | the user | `sessionId`, `revokedSessions` |
| `auth.password.change_failed` | A wrong current password at `POST /auth/password` (counted) | the user | `sessionId`, `reason: wrong_password` |
| `auth.2fa.reset` | A new 2FA secret is confirmed | the user | `sessionId`, `revokedSessions` |

The writer blanks any detail whose name contains "key", so passkey rows use
`credentialId` (the passkey's public identifier), never a field named after the key.

Each row is saved in the same transaction as the change it records: the sign-in and its
session, the failure count with the lock and the sessions the lock ended, the ended
session, the new owner and invite, the activated account. Failures that change nothing
(an unknown user, a disabled account) are written on their own.

## The client IP

The per-IP limit and the session's `ip` need the real client address. The browser talks
to the admin app, which forwards `/api/*` to this API, so the address travels in
`X-Forwarded-For`.

- **Admin app (`apps/platform-admin/server.mjs`).** Containers start the admin app with
  this file. It drops every `X-Forwarded-For`, `Forwarded` and `X-Real-IP` the browser sent
  and sets `X-Forwarded-For` to the connection's address. `ADMIN_TRUSTED_PROXIES` (IPs or
  CIDR ranges, empty by default) names proxies in front of the admin app: from one of them,
  the last address that proxy added is kept instead.
- **This API.** `TRUSTED_PROXIES` (IPs or CIDR ranges) names who may set
  `X-Forwarded-For`. Empty means nobody: the connection's own address is used. In compose
  it is the admin container's fixed address, `10.213.0.10`.
- **`next dev` does not use `server.mjs`,** so it does not protect the client IP. That is
  fine on your own machine only.
- **In production the platform API must be reachable only through the admin app,** never
  published directly. Otherwise anyone could reach it with a made-up `X-Forwarded-For`
  from an address it trusts.

## Kept in memory

The MFA tokens, passkey challenges, pending 2FA reset secrets, the per-IP failure counts
and the list of IPs already audited as `auth.ip_denied` live in the API process, not the
database. v1 runs one API process. A restart signs nobody out (sessions are in the
database), but unfinished sign-ins, passkey ceremonies and 2FA resets must start again, and
the IP counts start from zero. Running more than
one API process would need these moved to a shared store.

## Settings

| Setting | Used for |
|---|---|
| `ADMIN_APP_ORIGIN` | Required. The Origin check, the setup link, and the passkey origin and relying party ID (its host), e.g. `https://admin.example.com` (https in production). Changing its host makes existing passkeys stop working |
| `TRUSTED_PROXIES` | Who may set `X-Forwarded-For` (see above) |
| `ADMIN_ALLOWED_IPS` | The office IP list (see `../permissions/README.md`); empty only in development, which turns the check off |
| `STAFF_JWT_SIGNING_KEY_FILE` | Signs and checks access tokens (Ed25519) |
| `ENCRYPTION_KEY_FILE` | Encrypts each 2FA secret (AES-256-GCM, tied to its user's row) |

## Try it with curl

The API is on port 5000. Every POST needs the admin app's Origin, and `-c`/`-b` keep the
cookies in a file:

```bash
curl -i -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"username":"owner","password":"<your password>"}' http://localhost:5000/auth/sign-in
curl -i -c cookies.txt -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"mfaToken":"<from the step before>","code":"<from your app>"}' http://localhost:5000/auth/sign-in/code
curl -b cookies.txt http://localhost:5000/auth/me
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"code":"<a new code from your app>"}' http://localhost:5000/auth/mfa
curl -i -b cookies.txt -c cookies.txt -X POST -H "Origin: http://localhost:3100" http://localhost:5000/auth/refresh
curl -b cookies.txt http://localhost:5000/auth/sessions
curl -i -b cookies.txt -X DELETE -H "Origin: http://localhost:3100" http://localhost:5000/auth/sessions/<session id>
curl -i -b cookies.txt -X DELETE -H "Origin: http://localhost:3100" "http://localhost:5000/auth/sessions?except=current"
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"currentPassword":"<current>","newPassword":"<new, 12 to 128 characters>"}' http://localhost:5000/auth/password
curl -b cookies.txt -X POST -H "Origin: http://localhost:3100" http://localhost:5000/auth/2fa/reset
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"code":"<from the new app entry>"}' http://localhost:5000/auth/2fa/reset/confirm
curl -i -b cookies.txt -c cookies.txt -X POST -H "Origin: http://localhost:3100" http://localhost:5000/auth/sign-out
```

The password change and the 2FA reset need a fresh code from `/auth/mfa` first. Passkeys
need a browser (the device answers the challenge), so curl can only fetch their options.

Outside development the cookies are `Secure`, so curl sends them back only over https.
Delete `cookies.txt` when you are done.

## Files

| File | What |
|---|---|
| `auth.controller.ts` | Sign-in (code or passkey), refresh, sign-out, `/auth/me`, `/auth/mfa` (code or passkey) |
| `sign-in.service.ts` | The two sign-in steps |
| `step-up.service.ts` | The extra 2FA prompt, with a code or a passkey |
| `account.controller.ts`, `account.service.ts` | Your own password and 2FA reset |
| `passkeys/` | Passkeys: the routes to list, add and remove them, the shared check used at sign-in and the extra prompt, the challenge store and the WebAuthn settings |
| `failed-attempts.ts` | Counting failed attempts: the lock and the per-IP limit, wherever they happen |
| `session.service.ts` | Sessions: create, refresh, revoke, list and end your own, the per-request check |
| `sessions.controller.ts` | `GET` and `DELETE /auth/sessions`: your own sessions |
| `current-staff.ts` | `@CurrentStaff()`: the signed-in staff member the access guard found |
| `office-ip.ts`, `office-ip.middleware.ts` | The office IP check |
| `setup.controller.ts`, `setup.service.ts` | The setup link |
| `create-owner-command.ts` | The `create-owner` command (`src/create-owner.ts` starts it) |
| `invites.ts`, `staff-rules.ts` | Invites and setup links; username, name and email rules |
| `password.ts`, `totp.ts`, `access-token.ts`, `cookies.ts`, `random-token.ts` | The building blocks |
| `mfa-token-store.ts`, `ip-rate-limit.ts`, `pending-totp-store.ts` | In-memory stores (passkey challenges are in `passkeys/`) |
| `auth.repository.ts` | Database reads and writes for sign-in |
| `auth-audit.ts` | The audit actions and the request details every auth event carries |
