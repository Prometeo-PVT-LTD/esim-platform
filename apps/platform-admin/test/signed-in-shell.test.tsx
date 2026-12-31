// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignedInShell } from "../components/SignedInShell.js";
import { onSessionEnded } from "../lib/api.js";
import { type Me, SessionProvider } from "../lib/session.js";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const OWNER: Me = {
  id: "u1",
  name: "Made-up Owner",
  username: "owner",
  role: "owner",
  permissions: [{ code: "platform_user.view", requiresMfa: false }],
  mfaVerifiedUntil: null,
};

function answer(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

function renderShell() {
  return render(
    <SessionProvider>
      <SignedInShell>
        <p>Page content</p>
      </SignedInShell>
    </SessionProvider>,
  );
}

let assign: ReturnType<typeof vi.fn<(url: string) => void>>;

beforeEach(() => {
  assign = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { ...window.location, assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("signed-in pages", () => {
  it("show the top bar with name, role and the links the role may use", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, OWNER)),
    );
    renderShell();
    expect(screen.getByRole("status").textContent).toContain("Loading");
    expect(await screen.findByText("Page content")).toBeTruthy();
    expect(screen.getByText("Made-up Owner")).toBeTruthy();
    expect(screen.getByText("Owner")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Staff" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Account" })).toBeTruthy();
  });

  it("hide Staff from a role without platform_user.view", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(200, { ...OWNER, role: "billing", permissions: [] })),
    );
    renderShell();
    expect(await screen.findByText("Billing")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Staff" })).toBeNull();
  });

  it("go to sign-in when the session has ended (refresh fails too)", async () => {
    const ended = vi.fn<() => void>();
    onSessionEnded(ended);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(401, { message: "Not signed in" })),
    );
    renderShell();
    await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("sign out, then go to the sign-in page", async () => {
    const fetch = vi.fn(async (url: string) =>
      url === "/api/auth/me" ? answer(200, OWNER) : answer(204),
    );
    vi.stubGlobal("fetch", fetch);
    renderShell();
    await userEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/sign-in"));
    expect(fetch).toHaveBeenCalledWith(
      "/api/auth/sign-out",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("show the error message when /auth/me fails for another reason", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(502, { message: "The platform API is not available." })),
    );
    renderShell();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The platform API is not available.",
    );
  });
});
