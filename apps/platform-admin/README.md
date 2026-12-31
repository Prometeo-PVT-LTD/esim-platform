# platform-admin

The staff website, called **Admin** on screen. Platform staff sign in here, set up their
account, look after their own sessions, passkeys, password and 2FA app, and manage other
staff. Tenant screens come later.

It has no data of its own. Everything comes from `platform-api`, through this app's `/api`
proxy.

## Run it

`pnpm dev` from the repo root starts this app on http://localhost:3100, together with the API
on port 5000. With Podman it is the `platform-admin` container, on the same port. The root
`README.md` covers both, and how to create the first owner.

To try the full path with a fresh owner:

1. Run `create-owner` (see "First owner" in the root `README.md`) and open the link it prints.
2. Choose a password, scan the QR code with an authenticator app, and enter a code.
3. Sign in with your username, password and a code.

## Settings

| Variable | Where | What it is |
|---|---|---|
| `PLATFORM_API_URL` | Both | Where the proxy sends requests. Default `http://localhost:5000`; the container uses `http://platform-api:5000` |
| `ADMIN_TRUSTED_PROXIES` | Container only | IP addresses or CIDR ranges of a proxy in front of this app whose `X-Forwarded-For` is trusted. Empty: the browser's own connection is the client address. Read by `server.mjs` |

This app holds no secrets.

## How it talks to the API

- **Only through `/api`.** The browser calls `/api/<path>`, and `app/api/[...path]/route.ts`
  sends it on to `<PLATFORM_API_URL>/<path>`. Cookies and the `Origin` header pass through
  unchanged. The session cookies are HTTP-only, so page code never sees them. If the API
  can't be reached, the answer is 502 "The platform API is not available."
- **The client address.** In the container, `server.mjs` (with `client-address.mjs`) removes
  any forwarding headers the browser sent and sets `X-Forwarded-For` from the real
  connection, before Next sees the request. The API trusts that header only from this
  container. `next dev` does not do this.
- **One fetch helper: `lib/api.ts`.** Every screen uses `api()`. It does these things:
  - On a 401 it refreshes the session once, then repeats the call. If that fails too, the
    browser goes to `/sign-in?ended=1` ("Your session has ended").
  - On a 403 `mfa_required` it opens the "Confirm it's you" box (`lib/mfa-prompt.tsx`): a
    code, or a passkey if you have one. After that it repeats the call once. If you cancel,
    the screen shows nothing.
  - On any other error it throws `ApiError`, which carries the API's own message. Screens
    show that message as it is. They never add hints, such as whether a username exists.
- **Sign-in check before a page loads.** `proxy.ts` sends a browser without the
  `platform_refresh` cookie to `/sign-in`. It is only a first filter: the API checks every
  request.

## Pages

| Address | Who | What |
|---|---|---|
| `/sign-in` | Anyone | Username and password, then a 2FA code or a passkey. The second step ends after 5 minutes |
| `/setup/<token>` | Anyone with a link | Set a password, then an authenticator app (QR code and typed key). The address changes to `/setup` once the page loads |
| `/` | Signed in | Welcome, with links |
| `/account` | Signed in | Sessions, passkeys (add, remove, flagged), change password, set up a new 2FA app |
| `/staff` | `platform_user.view` | Everyone, and inviting someone new |
| `/staff/<id>` | `platform_user.view` | One person: edit name or email, change role, new setup link, unlock, enable, disable |

**Show only what you may do.** The signed-in layout loads `/auth/me` once.
`can(me, "<code>")` (`lib/session.tsx`) decides which links, buttons and cards appear. The
API still checks every request, and a refusal is shown in its own words.

## Setup links and other secrets

- **A setup link is shown once:** in the box after an invite, a new link, or an email change
  for someone still invited. It comes with a Copy button and "You won't see this link
  again". Escape and clicks outside don't close that box. Once it closes, the link is gone
  from the page.
- **The setup page keeps the token only in memory.** It replaces the address with `/setup`
  (`history.replaceState`), so the token is not in the address bar or history.
- **`/setup` pages send `Referrer-Policy: no-referrer`** (`next.config.ts`).
- **`next dev` request logging is off,** so request paths are never printed.
- **Neither this app nor the API logs request paths.** The integration test checks the
  API's output for setup addresses, tokens and passwords.

## Design

- **All colours, spacing, corner rounding and blur are in one file: `app/tokens.css`.**
  Change the look there, never in a component. The brand colours are Midnight Ink `#050A14`,
  Azure Blue `#0080FF` and Emerald `#00E5A0`. Components use names such as `bg-surface`,
  `text-muted` and `border-line`, which switch with the theme.
- **Dark by default,** with a light theme. The switch in the top bar is remembered in the
  browser (`lib/theme.ts`). A small script in `app/layout.tsx` applies it before the first
  paint, so the page doesn't flash.
- **Glass cards** (`.glass` in `app/globals.css`), the system font, and no downloaded fonts
  or images.
- **A soft CSS-only gradient** sits behind sign-in and setup. It stops moving when the
  system asks for reduced motion.

## Folders

| Folder | What |
|---|---|
| `app/(public)` | Pages for people not signed in: sign-in and setup |
| `app/(signed-in)` | Pages behind sign-in. Their layout loads `/auth/me`, registers the 2FA prompt and draws the top bar |
| `app/api/[...path]` | The proxy to the API |
| `components/ui` | Small building blocks: Button, TextField, CodeField, Dialog, ConfirmDialog, Notice, Badge, GlassCard, QrCode, ThemeSwitch |
| `components/<area>` | One folder per area: `sign-in`, `setup`, `account`, `staff` |
| `lib` | No screens: the fetch helper, the session, the 2FA prompt, passkeys, `useLoad` (load a GET) and `useAction` (run a change, keep the error), formatting, theme |
| `test` | Screen and helper tests |
| `test/integration` | The end-to-end test against a real API |

## Adding a screen

1. Add the page under `app/(signed-in)/<name>/page.tsx`, rendering one component from
   `components/<area>/`.
2. Load data with `useLoad("/path")`. Make changes inside `run()` from `useAction()`, which
   shows the API's refusal and ignores a cancelled 2FA prompt.
3. Show each button only if `can(me, code)` allows it.
4. Add a link in `components/TopBar.tsx` if it needs one, with its permission.
5. Use colours and spacing from `app/tokens.css` only.

Passkeys use `@simplewebauthn/browser`, through `lib/passkeys.ts`.

## Tests

```bash
pnpm --filter @esim-platform/platform-admin test
pnpm --filter @esim-platform/platform-admin test:integration
```

- **`test`** needs nothing running. Screens are tested in jsdom with Testing Library, against
  a fake API (`test/fake-api.ts`): every state, refusal and the 2FA prompt.
- **`test:integration`** goes through the proxy against a real platform-api, on a database it
  creates with a random name and drops afterwards. It needs Postgres: `DATABASE_URL` (CI), or
  `DATABASE_URL_FILE` in the repo root `.env`. It compiles the API into
  `apps/platform-api/node_modules/.cache/platform-admin-integration` (gitignored, not
  `dist`, so a running `pnpm dev` is not disturbed). It starts the API with throwaway keys
  and computes 2FA codes itself. The story it runs:
  1. create-owner, setup, sign-in, `/auth/me`
  2. an invite, which needs a 2FA code
  3. the new person's setup and sign-in
  4. the owner disables them, and their next request fails
- **Made-up values only.** Names, emails and passwords in tests are made up, and no real
  link or code is ever written down.
