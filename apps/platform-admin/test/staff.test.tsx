// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignedInShell } from "../components/SignedInShell.js";
import { LINK_TEXT } from "../components/staff/OneTimeLink.js";
import { DETAIL_TEXT, StaffDetailView } from "../components/staff/StaffDetailView.js";
import { STAFF_TEXT, StaffList } from "../components/staff/StaffList.js";
import { MfaPromptProvider } from "../lib/mfa-prompt.js";
import { SessionProvider } from "../lib/session.js";
import { type Answer, fakeApi, ME, MFA_REQUIRED, refusal } from "./fake-api.js";

vi.mock("next/navigation", () => ({ usePathname: () => "/staff" }));

const PERSON = {
  id: "00000000-0000-4000-8000-000000000002",
  username: "made.up.support",
  name: "Made-up Support",
  email: "support@example.test",
  role: "support",
  status: "active",
  lastLoginAt: "2026-12-29T10:00:00.000Z",
  createdAt: "2026-12-01T10:00:00.000Z",
};
const DETAIL = { ...PERSON, lockedUntil: null, passkeyCount: 1, openInvite: null };
const INVITED = {
  ...DETAIL,
  status: "invited",
  lastLoginAt: null,
  passkeyCount: 0,
  openInvite: { expiresAt: "2026-12-31T10:00:00.000Z" },
};
const OWNER_ROW = { ...PERSON, id: ME.id, username: ME.username, name: ME.name, role: "owner" };
const LINK = "http://localhost:3100/setup/made-up-not-a-real-token";
const PATH = `/staff/${PERSON.id}`;

let api: ReturnType<typeof fakeApi>;

function show(page: ReactNode, routes: Record<string, Answer[]>, me: object = ME) {
  api = fakeApi({ "GET /auth/me": [{ status: 200, body: me }], ...routes });
  render(
    <SessionProvider>
      <MfaPromptProvider>
        <SignedInShell>{page}</SignedInShell>
      </MfaPromptProvider>
    </SessionProvider>,
  );
  return userEvent.setup();
}

const withOnly = (...codes: string[]) => ({
  ...ME,
  permissions: codes.map((code) => ({ code, requiresMfa: false })),
});

const listRoutes = (people: object[] = [OWNER_ROW, PERSON]) => ({
  "GET /staff": [{ status: 200, body: { staff: people } }],
  "GET /auth/passkeys": [{ status: 200, body: { passkeys: [] } }],
});

async function confirmWithCode(user: ReturnType<typeof userEvent.setup>) {
  const prompt = await screen.findByRole("dialog", { name: "Confirm it's you" });
  await user.type(within(prompt).getByLabelText("6-digit code"), "123456");
  await user.click(within(prompt).getByRole("button", { name: "Confirm" }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("staff list", () => {
  it("lists everyone with their role and status", async () => {
    show(
      <StaffList />,
      listRoutes([OWNER_ROW, PERSON, { ...PERSON, id: "x", status: "disabled" }]),
    );
    expect(await screen.findAllByText("Made-up Support")).toHaveLength(2);
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(screen.getAllByText("Active")).toHaveLength(2);
    expect(screen.getAllByRole("link", { name: "Made-up Support" })[0]?.getAttribute("href")).toBe(
      `/staff/${PERSON.id}`,
    );
  });

  it("hides Invite without permission to invite", async () => {
    show(<StaffList />, listRoutes(), withOnly("platform_user.view"));
    await screen.findByRole("heading", { name: "Staff" });
    expect(screen.queryByRole("button", { name: "Invite someone" })).toBeNull();
  });

  it("says so without permission to view", async () => {
    show(<StaffList />, listRoutes(), withOnly());
    expect((await screen.findByRole("alert")).textContent).toBe(STAFF_TEXT.noAccess);
    expect(api.calls.some((c) => c.path === "/staff")).toBe(false);
  });
});

describe("invite", () => {
  async function fillInvite(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "Invite someone" }));
    const dialog = screen.getByRole("dialog", { name: "Invite a staff member" });
    await user.type(within(dialog).getByLabelText("Full name"), "Made-up Person");
    await user.type(within(dialog).getByLabelText("Username"), "made.up.person");
    await user.type(within(dialog).getByLabelText("Email"), "person@example.test");
    await user.selectOptions(within(dialog).getByLabelText("Role"), "operator");
    await user.click(within(dialog).getByRole("button", { name: "Invite as Operator" }));
    return dialog;
  }

  it("asks for 2FA, then shows the link once with a copy button; it is gone after Done", async () => {
    const user = show(<StaffList />, {
      ...listRoutes(),
      "POST /staff/invites": [
        MFA_REQUIRED,
        {
          status: 201,
          body: { userId: "u3", link: LINK, expiresAt: "2026-12-31T10:00:00.000Z", renewed: false },
        },
      ],
      "POST /auth/mfa": [{ status: 204 }],
    });
    await fillInvite(user);
    await confirmWithCode(user);

    const done = await screen.findByRole("dialog", { name: "Made-up Person was invited" });
    expect(within(done).getByText(LINK_TEXT.once)).toBeTruthy();
    expect((within(done).getByLabelText("Setup link") as HTMLInputElement).value).toBe(LINK);
    await user.click(within(done).getByRole("button", { name: "Copy" }));
    expect(await within(done).findByText(LINK_TEXT.copied)).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe(LINK);

    // Escape doesn't close it by accident.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Made-up Person was invited" })).toBeTruthy();

    await user.click(within(done).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.innerHTML).not.toContain(LINK);
    expect(api.calls.filter((c) => c.path === "/staff").length).toBe(2);
    expect(api.calls.find((c) => c.path === "/staff/invites")?.body).toEqual({
      username: "made.up.person",
      name: "Made-up Person",
      email: "person@example.test",
      role: "operator",
    });
  });

  it("shows the API's refusal as it is", async () => {
    const user = show(<StaffList />, {
      ...listRoutes(),
      "POST /staff/invites": [
        refusal(409, "email_taken", "That email is already used by a staff member"),
      ],
    });
    const dialog = await fillInvite(user);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That email is already used by a staff member",
    );
  });

  it("lists each field the API turned down", async () => {
    const user = show(<StaffList />, {
      ...listRoutes(),
      "POST /staff/invites": [
        {
          status: 422,
          body: {
            error: {
              code: "invalid_input",
              message: "The request body is not valid",
              details: {
                problems: [{ path: "username", message: "must be at least 3 characters" }],
              },
            },
          },
        },
      ],
    });
    const dialog = await fillInvite(user);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "The request body is not valid\nUsername: must be at least 3 characters",
    );
  });

  it("explains a renewed invite", async () => {
    const user = show(<StaffList />, {
      ...listRoutes(),
      "POST /staff/invites": [
        {
          status: 200,
          body: { userId: "u3", link: LINK, expiresAt: "2026-12-31T10:00:00.000Z", renewed: true },
        },
      ],
    });
    await fillInvite(user);
    expect(await screen.findByText(LINK_TEXT.renewed)).toBeTruthy();
  });
});

describe("staff detail", () => {
  const detail = (body: object, more: Record<string, Answer[]> = {}) => ({
    [`GET ${PATH}`]: [{ status: 200, body }],
    "GET /auth/passkeys": [{ status: 200, body: { passkeys: [] } }],
    ...more,
  });
  const buttons = () => screen.getAllByRole("button").map((b) => b.textContent);

  it("shows their details and only the actions that fit their status", async () => {
    show(<StaffDetailView id={PERSON.id} />, detail(DETAIL));
    expect(await screen.findByRole("heading", { name: "Made-up Support" })).toBeTruthy();
    expect(screen.getByText("support@example.test")).toBeTruthy();
    expect(buttons()).toEqual(
      expect.arrayContaining(["Edit name or email", "Change role", "Disable"]),
    );
    expect(buttons()).not.toEqual(expect.arrayContaining(["Unlock"]));
    expect(buttons()).not.toEqual(expect.arrayContaining(["Enable"]));
    expect(buttons()).not.toEqual(expect.arrayContaining(["New setup link"]));
  });

  it("shows only what your permissions allow", async () => {
    show(<StaffDetailView id={PERSON.id} />, detail(DETAIL), withOnly("platform_user.view"));
    await screen.findByRole("heading", { name: "Made-up Support" });
    expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit name or email" })).toBeNull();
  });

  it("on your own page, offers no role change or disable", async () => {
    show(<StaffDetailView id={ME.id} />, {
      [`GET /staff/${ME.id}`]: [{ status: 200, body: { ...DETAIL, ...OWNER_ROW } }],
    });
    expect(await screen.findByText(DETAIL_TEXT.yourself)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change role" })).toBeNull();
  });

  it("disables after confirming", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(DETAIL, {
        [`POST ${PATH}/disable`]: [{ status: 204 }],
        [`GET ${PATH}`]: [
          { status: 200, body: DETAIL },
          { status: 200, body: { ...DETAIL, status: "disabled" } },
        ],
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Disable" }));
    const dialog = screen.getByRole("dialog", { name: "Disable Made-up Support?" });
    await user.click(within(dialog).getByRole("button", { name: "Disable" }));
    expect(
      await screen.findByText("Made-up Support was disabled and signed out everywhere."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable" })).toBeTruthy();
    expect(api.changes()).toEqual([`POST ${PATH}/disable`]);
  });

  it("shows the API's refusal in the confirm box", async () => {
    const message = "This is the last active owner, so the change would leave nobody in charge";
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(DETAIL, { [`POST ${PATH}/disable`]: [refusal(409, "last_owner", message)] }),
    );
    await user.click(await screen.findByRole("button", { name: "Disable" }));
    const dialog = screen.getByRole("dialog", { name: "Disable Made-up Support?" });
    await user.click(within(dialog).getByRole("button", { name: "Disable" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(message);
  });

  it("changes the role after 2FA, and shows a ceiling refusal", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(DETAIL, {
        [`PUT ${PATH}/role`]: [
          MFA_REQUIRED,
          refusal(409, "permission_ceiling", "That role has permissions you don't hold"),
          { status: 204 },
        ],
        "POST /auth/mfa": [{ status: 204 }],
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Change role" }));
    const dialog = screen.getByRole("dialog", { name: "Change Made-up Support's role" });
    await user.selectOptions(within(dialog).getByLabelText("Role"), "owner");
    await user.click(within(dialog).getByRole("button", { name: "Change role" }));
    await confirmWithCode(user);
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "That role has permissions you don't hold",
    );
    await user.selectOptions(within(dialog).getByLabelText("Role"), "billing");
    await user.click(within(dialog).getByRole("button", { name: "Change role" }));
    expect(await screen.findByText("Made-up Support is now Billing.")).toBeTruthy();
    expect(api.calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([
      { role: "owner" },
      { role: "owner" },
      { role: "billing" },
    ]);
  });

  it("makes a new setup link for someone invited and shows it once", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(INVITED, {
        [`POST ${PATH}/invite`]: [
          {
            status: 200,
            body: {
              userId: PERSON.id,
              link: LINK,
              expiresAt: "2026-12-31T12:00:00.000Z",
              renewed: true,
            },
          },
        ],
      }),
    );
    await user.click(await screen.findByRole("button", { name: "New setup link" }));
    await user.click(screen.getByRole("button", { name: "Make a new link" }));
    const dialog = await screen.findByRole("dialog", {
      name: "New setup link for Made-up Support",
    });
    expect((within(dialog).getByLabelText("Setup link") as HTMLInputElement).value).toBe(LINK);
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(document.body.innerHTML).not.toContain(LINK);
  });

  it("asks for a new link when an enabled invitee has none", async () => {
    show(<StaffDetailView id={PERSON.id} />, detail({ ...INVITED, openInvite: null }));
    expect(await screen.findByText(DETAIL_TEXT.needsLink)).toBeTruthy();
  });

  it("edits only what changed; a new email for someone invited gives a new link", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(INVITED, {
        [`PATCH ${PATH}`]: [
          { status: 200, body: { staff: { ...INVITED, email: "new@example.test" }, link: LINK } },
        ],
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Edit name or email" }));
    const dialog = screen.getByRole("dialog", { name: "Edit Made-up Support" });
    await user.clear(within(dialog).getByLabelText("Email"));
    await user.type(within(dialog).getByLabelText("Email"), "new@example.test");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await screen.findByRole("dialog", { name: "New setup link for Made-up Support" }),
    ).toBeTruthy();
    expect(api.calls.find((c) => c.method === "PATCH")?.body).toEqual({
      email: "new@example.test",
    });
  });

  it("unlocks someone locked", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail(
        { ...DETAIL, status: "locked", lockedUntil: "2026-12-30T10:15:00.000Z" },
        { [`POST ${PATH}/unlock`]: [{ status: 204 }] },
      ),
    );
    expect(await screen.findByText("Locked until")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(
      await screen.findByText("Made-up Support was unlocked and can sign in again."),
    ).toBeTruthy();
  });

  it("enables someone disabled", async () => {
    const user = show(
      <StaffDetailView id={PERSON.id} />,
      detail({ ...DETAIL, status: "disabled" }, { [`POST ${PATH}/enable`]: [{ status: 204 }] }),
    );
    await user.click(await screen.findByRole("button", { name: "Enable" }));
    expect(await screen.findByText("Made-up Support was enabled.")).toBeTruthy();
    expect(api.changes()).toEqual([`POST ${PATH}/enable`]);
  });

  it("shows the API's message for an unknown id", async () => {
    show(<StaffDetailView id="nope" />, {
      "GET /staff/nope": [refusal(404, "not_found", "Staff member not found")],
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Staff member not found");
    expect(screen.getByRole("link", { name: "← All staff" })).toBeTruthy();
  });
});
