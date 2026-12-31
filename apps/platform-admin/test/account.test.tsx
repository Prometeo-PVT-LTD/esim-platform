// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountPage } from "../components/account/AccountPage.js";
import { PASSKEY_TEXT } from "../components/account/PasskeysCard.js";
import { PASSWORD_CHANGED } from "../components/account/PasswordCard.js";
import { TWO_FACTOR_TEXT } from "../components/account/TwoFactorCard.js";
import { PASSWORD_MESSAGES } from "../components/setup/SetPassword.js";
import { SignedInShell } from "../components/SignedInShell.js";
import { MfaPromptProvider } from "../lib/mfa-prompt.js";
import { PASSKEY_NOT_USED } from "../lib/passkeys.js";
import { SessionProvider } from "../lib/session.js";
import { type Answer, fakeApi, ME, MFA_REQUIRED, refusal } from "./fake-api.js";

vi.mock("next/navigation", () => ({ usePathname: () => "/account" }));
const webauthn = vi.hoisted(() => ({
  startRegistration: vi.fn(),
  startAuthentication: vi.fn(),
  browserSupportsWebAuthn: vi.fn(() => true),
}));
vi.mock("@simplewebauthn/browser", () => webauthn);

const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const SESSIONS = [
  {
    id: "s-current",
    createdAt: "2026-12-30T09:00:00.000Z",
    lastUsedAt: "2026-12-30T10:00:00.000Z",
    expiresAt: "2026-12-30T21:00:00.000Z",
    ip: "198.51.100.7",
    userAgent: MAC_CHROME,
    current: true,
  },
  {
    id: "s-phone",
    createdAt: "2026-12-30T08:00:00.000Z",
    lastUsedAt: "2026-12-30T08:30:00.000Z",
    expiresAt: "2026-12-30T20:00:00.000Z",
    ip: "198.51.100.8",
    userAgent: IPHONE_SAFARI,
    current: false,
  },
];
const PASSKEY = {
  id: "p1",
  name: "Old laptop",
  createdAt: "2026-12-01T10:00:00.000Z",
  lastUsedAt: null,
  flaggedAt: null,
};
const URI = "otpauth://totp/eSIM%20Platform%3Amade.up?secret=NEWMADEUPKEY234&issuer=x";

let api: ReturnType<typeof fakeApi>;
let assign: ReturnType<typeof vi.fn<(url: string) => void>>;

function setup(routes: Record<string, Answer[]> = {}) {
  api = fakeApi({
    "GET /auth/me": [{ status: 200, body: ME }],
    "GET /auth/sessions": [{ status: 200, body: { sessions: SESSIONS } }],
    "GET /auth/passkeys": [{ status: 200, body: { passkeys: [] } }],
    ...routes,
  });
  render(
    <SessionProvider>
      <MfaPromptProvider>
        <SignedInShell>
          <AccountPage />
        </SignedInShell>
      </MfaPromptProvider>
    </SessionProvider>,
  );
  return userEvent.setup();
}

const card = async (name: string) =>
  (await screen.findByRole("heading", { name })).closest(".glass") as HTMLElement;

beforeEach(() => {
  assign = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { ...window.location, assign });
  webauthn.startRegistration.mockReset();
  webauthn.browserSupportsWebAuthn.mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("account: sessions", () => {
  it("lists sessions with the device, marking this one", async () => {
    setup();
    const sessions = await card("Sessions");
    expect(await within(sessions).findByText("Chrome on macOS")).toBeTruthy();
    expect(within(sessions).getByText("This device")).toBeTruthy();
    expect(within(sessions).getByText("Safari on iOS")).toBeTruthy();
  });

  it("ends another session and reloads the list", async () => {
    const user = setup({
      "DELETE /auth/sessions/s-phone": [{ status: 204 }],
      "GET /auth/sessions": [
        { status: 200, body: { sessions: SESSIONS } },
        { status: 200, body: { sessions: [SESSIONS[0]] } },
      ],
    });
    await user.click(await screen.findByRole("button", { name: "End session: Safari on iOS" }));
    await vi.waitFor(() => expect(screen.queryByText("Safari on iOS")).toBeNull());
    expect(api.changes()).toEqual(["DELETE /auth/sessions/s-phone"]);
  });

  it("ends all other sessions after confirming, and says how many", async () => {
    const user = setup({
      "DELETE /auth/sessions?except=current": [{ status: 200, body: { ended: 1 } }],
    });
    await user.click(await screen.findByRole("button", { name: "End all other sessions" }));
    const dialog = screen.getByRole("dialog", { name: "End all other sessions?" });
    await user.click(within(dialog).getByRole("button", { name: "End them" }));
    expect(await screen.findByText("1 other session was ended.")).toBeTruthy();
    expect(api.changes()).toEqual(["DELETE /auth/sessions?except=current"]);
  });

  it("signing out this device ends its session and goes to sign-in", async () => {
    const user = setup({ "DELETE /auth/sessions/s-current": [{ status: 204 }] });
    await user.click(await screen.findByRole("button", { name: "Sign out of this device" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/sign-in"));
  });
});

describe("account: passkeys", () => {
  it("adds a passkey: the 2FA prompt opens first, then the device, then it is saved", async () => {
    webauthn.startRegistration.mockResolvedValue({ id: "made-up-credential" });
    const user = setup({
      "POST /auth/passkeys/options": [
        MFA_REQUIRED,
        { status: 200, body: { challenge: "made-up" } },
      ],
      "POST /auth/mfa": [{ status: 204 }],
      "POST /auth/passkeys": [{ status: 201, body: { ...PASSKEY, id: "p2", name: "MacBook" } }],
      "GET /auth/passkeys": [
        { status: 200, body: { passkeys: [] } },
        { status: 200, body: { passkeys: [] } },
        { status: 200, body: { passkeys: [{ ...PASSKEY, id: "p2", name: "MacBook" }] } },
      ],
    });
    expect(await screen.findByText("You have no passkeys yet.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Add a passkey" }));
    await user.type(screen.getByLabelText("Name"), "  MacBook ");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    const prompt = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(within(prompt).getByLabelText("6-digit code"), "123456");
    await user.click(within(prompt).getByRole("button", { name: "Confirm" }));

    expect(await screen.findByText(PASSKEY_TEXT.added)).toBeTruthy();
    expect(await screen.findByText("MacBook")).toBeTruthy();
    expect(webauthn.startRegistration).toHaveBeenCalledWith({
      optionsJSON: { challenge: "made-up" },
    });
    expect(api.calls.find((c) => c.path === "/auth/passkeys" && c.method === "POST")?.body).toEqual(
      {
        response: { id: "made-up-credential" },
        name: "MacBook",
      },
    );
  });

  it("a cancelled device prompt says so in the dialog and saves nothing", async () => {
    webauthn.startRegistration.mockRejectedValue(new Error("NotAllowedError"));
    const user = setup({
      "POST /auth/passkeys/options": [{ status: 200, body: { challenge: "x" } }],
    });
    await user.click(await screen.findByRole("button", { name: "Add a passkey" }));
    await user.type(screen.getByLabelText("Name"), "MacBook");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const dialog = screen.getByRole("dialog", { name: "Add a passkey" });
    expect((await within(dialog).findByRole("alert")).textContent).toBe(PASSKEY_NOT_USED);
    expect(api.changes()).toEqual(["POST /auth/passkeys/options"]);
  });

  it("shows the API's refusal at the limit", async () => {
    const user = setup({
      "POST /auth/passkeys/options": [
        refusal(409, "passkey_limit", "You already have 10 passkeys. Remove one first."),
      ],
    });
    await user.click(await screen.findByRole("button", { name: "Add a passkey" }));
    await user.type(screen.getByLabelText("Name"), "MacBook");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "You already have 10 passkeys. Remove one first.",
    );
  });

  it("shows a flagged passkey with an explanation", async () => {
    setup({
      "GET /auth/passkeys": [
        {
          status: 200,
          body: { passkeys: [{ ...PASSKEY, flaggedAt: "2026-12-29T10:00:00.000Z" }] },
        },
      ],
    });
    expect(await screen.findByText("Flagged")).toBeTruthy();
    expect(screen.getByText(/counter went backwards/)).toBeTruthy();
  });

  it("removes a passkey after confirming", async () => {
    const user = setup({
      "GET /auth/passkeys": [
        { status: 200, body: { passkeys: [PASSKEY] } },
        { status: 200, body: { passkeys: [] } },
      ],
      "DELETE /auth/passkeys/p1": [{ status: 204 }],
    });
    await user.click(await screen.findByRole("button", { name: "Remove passkey Old laptop" }));
    const dialog = screen.getByRole("dialog", { name: 'Remove "Old laptop"?' });
    await user.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText('"Old laptop" was removed.')).toBeTruthy();
    expect(api.changes()).toEqual(["DELETE /auth/passkeys/p1"]);
  });

  it("explains when the browser can't create passkeys", async () => {
    webauthn.browserSupportsWebAuthn.mockReturnValue(false);
    setup();
    expect(await screen.findByText(PASSKEY_TEXT.unsupported)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).toBeNull();
  });
});

describe("account: password", () => {
  async function fill(
    user: ReturnType<typeof userEvent.setup>,
    next = "a new made-up phrase",
    repeat = next,
  ) {
    const password = await card("Password");
    await user.type(within(password).getByLabelText("Current password"), "the current made-up one");
    await user.type(within(password).getByLabelText("New password"), next);
    await user.type(within(password).getByLabelText("Repeat the new password"), repeat);
    await user.click(within(password).getByRole("button", { name: "Change password" }));
    return password;
  }

  it("changes the password", async () => {
    const user = setup({ "POST /auth/password": [{ status: 204 }] });
    await fill(user);
    expect(await screen.findByText(PASSWORD_CHANGED)).toBeTruthy();
    expect(api.calls.find((c) => c.path === "/auth/password")?.body).toEqual({
      currentPassword: "the current made-up one",
      newPassword: "a new made-up phrase",
    });
  });

  it("checks the new password locally first", async () => {
    const user = setup();
    await fill(user, "a new made-up phrase", "something else entirely");
    expect((await screen.findByRole("alert")).textContent).toBe(PASSWORD_MESSAGES.mismatch);
    expect(api.changes()).toEqual([]);
  });

  it("shows the API's message for a wrong current password", async () => {
    const user = setup({
      "POST /auth/password": [
        refusal(400, "wrong_password", "The current password is not correct"),
      ],
    });
    await fill(user);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The current password is not correct",
    );
  });
});

describe("account: 2FA reset", () => {
  it("shows the new QR code and key, then a code from it switches over", async () => {
    const user = setup({
      "POST /auth/2fa/reset": [
        { status: 200, body: { otpauthUri: URI, expiresAt: "2026-12-30T10:05:00.000Z" } },
      ],
      "POST /auth/2fa/reset/confirm": [{ status: 204 }],
    });
    await user.click(await screen.findByRole("button", { name: "Set up a new authenticator app" }));
    expect(await screen.findByRole("img", { name: /QR code/ })).toBeTruthy();
    expect(screen.getByText("NEWM ADEU PKEY 234")).toBeTruthy();
    await user.type(screen.getByLabelText("Code from the app"), "123456");
    await user.click(screen.getByRole("button", { name: "Use the new app" }));
    expect(await screen.findByText(TWO_FACTOR_TEXT.done)).toBeTruthy();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
  });

  it("a wrong code shows the API's message and keeps the new key", async () => {
    const user = setup({
      "POST /auth/2fa/reset": [
        { status: 200, body: { otpauthUri: URI, expiresAt: "2026-12-30T10:05:00.000Z" } },
      ],
      "POST /auth/2fa/reset/confirm": [refusal(400, "wrong_code", "The code is not correct")],
    });
    await user.click(await screen.findByRole("button", { name: "Set up a new authenticator app" }));
    await user.type(await screen.findByLabelText("Code from the app"), "111111");
    await user.click(screen.getByRole("button", { name: "Use the new app" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The code is not correct");
    expect(screen.getByRole("img", { name: /QR code/ })).toBeTruthy();
  });

  it("after 5 minutes, says the key expired and goes back to the start", async () => {
    const user = setup({
      "POST /auth/2fa/reset": [
        { status: 200, body: { otpauthUri: URI, expiresAt: "2026-12-30T10:05:00.000Z" } },
      ],
      "POST /auth/2fa/reset/confirm": [
        refusal(409, "no_pending_reset", "Start the 2FA reset again"),
      ],
    });
    await user.click(await screen.findByRole("button", { name: "Set up a new authenticator app" }));
    await user.type(await screen.findByLabelText("Code from the app"), "111111");
    await user.click(screen.getByRole("button", { name: "Use the new app" }));
    expect((await screen.findByRole("alert")).textContent).toBe(TWO_FACTOR_TEXT.expired);
    expect(screen.getByRole("button", { name: "Set up a new authenticator app" })).toBeTruthy();
  });
});
