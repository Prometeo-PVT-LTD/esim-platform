# Staff

Platform staff management: see everyone, invite new people, change their details and role,
and disable, enable or unlock them. A person's own password, 2FA app and passkeys are in
`../auth/README.md`.

## Requests

| Request | Permission | Does |
|---|---|---|
| `GET /staff` | `platform_user.view` | `{ staff: [{ id, username, name, email, role, status, lastLoginAt, createdAt }] }`, everyone including invited and disabled people, oldest first |
| `GET /staff/{id}` | `platform_user.view` | The same, plus `lockedUntil`, `passkeyCount` and `openInvite: { expiresAt }` (the link itself is never shown again) |
| `POST /staff/invites { username, name, email, role }` | `platform_user.create` (MFA) | Creates the person as invited, with a setup link: 201 `{ userId, link, expiresAt, renewed: false }` |
| `POST /staff/{id}/invite` | `platform_user.create` (MFA) | A new link for someone still invited (200, same shape) |
| `PATCH /staff/{id} { name?, email? }` | `platform_user.update` | 200 `{ staff, link }`; `link` is null unless an invited person's email changed |
| `PUT /staff/{id}/role { role }` | `platform_user.role.change` (MFA) | 204 |
| `POST /staff/{id}/disable` | `platform_user.disable` | 204 |
| `POST /staff/{id}/enable` | `platform_user.enable` | 204 |
| `POST /staff/{id}/unlock` | `platform_user.unlock` | 204 |

An unknown id, or text that is not an id: 404 `not_found`. A malformed body: 422
`invalid_input` with `details.problems`. Refusals are 409 with the codes below.

## Invites and setup links

- The body follows the `create-owner` rules (`../auth/staff-rules.ts`): username 3 to 50
  characters, name, email. A username already used: 409 `username_taken`; an email already
  used: 409 `email_taken`. When both are taken, the email is reported.
- **The link** is `<ADMIN_APP_ORIGIN>/setup/<token>`. It works once, for 24 hours, and is
  shown only in this answer (only its hash is stored, and it is never audited). Send it to
  the person; they set a password and their 2FA app on it, exactly like the first owner.
- **Inviting an email that is still invited** (compared without regard to case) renews
  instead of refusing: the new username, name and role replace the old ones, the old link
  stops working, an unfinished password or 2FA is cleared, and the answer is 200 with
  `renewed: true`. `POST /staff/{id}/invite` does the same without changing anything else;
  for someone not invited it is 409 `not_invited`.
- **Changing an invited person's email** cancels their link and returns a new one for the
  new email, once, in the `PATCH` answer. A change of letter case only gives no new link.
  For people who are not invited, the email simply changes.

## Rules

- **Permission ceiling.** Wherever a role is given (invites, renewals, role changes), every
  permission of that role must be one you hold yourself; otherwise 409
  `permission_ceiling`. Nobody can invite or promote someone above themselves.
- **Not yourself.** You can't change your own role (409 `own_role`) or disable yourself
  (409 `own_account`).
- **Last owner.** A change that would leave no owner in charge is refused with 409
  `last_owner`: moving the last owner to another role, or disabling them. An owner who is
  active or locked counts (a lock lifts by itself); invited and disabled owners don't.
  Role changes and disables take a lock, so two at the same moment can't both remove the
  last owner.
- **Repeated calls** (disabling someone already disabled, unlocking someone who isn't
  locked, setting the role they already have) answer 204, change nothing and write no audit
  row.

## Status changes

| Request | From | Effect |
|---|---|---|
| Disable | invited, active, locked | Status `disabled`. Every session ends at once (audited as `auth.session.revoked` with reason `disabled`), their open links are cancelled, and so are their MFA tokens and passkey challenges. For someone who was invited, an unfinished password or 2FA is cleared too |
| Enable | disabled | Back to `active` if they had finished setup, otherwise to `invited` (send a new link with `POST /staff/{id}/invite`). Clears any lock and the failure count. Ended sessions stay ended |
| Unlock | locked | Back to `active` now instead of after 15 minutes, and the failure count goes to 0 |

A role change or disable takes effect on the person's very next request, because
permissions and status are read on every request (`../permissions/README.md`).

## Audit

Every row's actor (`platform_user_id`) is the staff member who made the change; the person
changed is `userId` in the details. Links and tokens are never recorded.

| Action | When | Details |
|---|---|---|
| `staff.invited` | A new invite | `userId`, `inviteId`, `email`, `username`, `role` |
| `staff.invite_renewed` | Re-inviting an invited email, or `POST /staff/{id}/invite` | `userId`, `inviteId`, `email`, `role`, `revokedInvites`, `changes` (what the re-invite changed, as `{ field: { from, to } }`) |
| `staff.updated` | `PATCH` changed something | `userId`, `changes`; `inviteId` and `revokedInvites` when an invited person's email changed |
| `staff.role_changed` | A role change | `userId`, `from`, `to` |
| `staff.disabled` | A disable | `userId`, `fromStatus`, `revokedSessions`, `revokedInvites` |
| `staff.enabled` | An enable | `userId`, `toStatus` |
| `staff.unlocked` | An unlock | `userId`, `lockedUntil` (when the lock would have ended) |

Each row is saved in the same transaction as the change.

## Not built yet

Disabling someone does not end their break-glass support sessions yet; that arrives with
break-glass (P7-B04).

## Try it with curl

Sign in as an owner first (see `../auth/README.md`), and confirm a fresh 2FA code with
`POST /auth/mfa` before inviting or changing a role:

```bash
curl -b cookies.txt http://localhost:5000/staff
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"username":"test.support","name":"Test Support","email":"support@example.com","role":"support"}' http://localhost:5000/staff/invites
curl -i -b cookies.txt -X PUT -H "Origin: http://localhost:3100" -H "Content-Type: application/json" -d '{"role":"billing"}' http://localhost:5000/staff/<id>/role
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" http://localhost:5000/staff/<id>/disable
curl -i -b cookies.txt -X POST -H "Origin: http://localhost:3100" http://localhost:5000/staff/<id>/enable
```

Open the `link` from the invite answer in the admin app to finish setup.

## Files

| File | What |
|---|---|
| `staff.controller.ts` | The routes |
| `staff.service.ts` | The rules, the changes and their audit rows |
| `staff.schemas.ts` | Request and answer shapes |
| `staff.module.ts` | Wiring |

Invites and setup links themselves are shared with `create-owner`: `../auth/invites.ts`.
