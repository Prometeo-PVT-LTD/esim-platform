// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, isMfaCancelled } from "../lib/api.js";
import { MfaPromptProvider } from "../lib/mfa-prompt.js";

const webauthn = vi.hoisted(() => ({
  startAuthentication: vi.fn(),
  browserSupportsWebAuthn: vi.fn(() => true),
}));
vi.mock("@simplewebauthn/browser", () => ({ ...webauthn, startRegistration: vi.fn() }));

const MFA_REQUIRED = {
  status: 403,
  body: { error: { code: "mfa_required", message: "Confirm this action with a 2FA code first" } },
};

type Answer = { status: number; body?: unknown };
let routes: Record<string, Answer[]>;
let calls: { method: string; path: string; body: unknown }[];

function respond({ status, body }: Answer) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

beforeEach(() => {
  calls = [];
  routes = {
    "PUT /staff/made-up/role": [MFA_REQUIRED, { status: 204 }],
    "GET /auth/passkeys": [{ status: 200, body: { passkeys: [] } }],
    "POST /auth/mfa": [{ status: 204 }],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(/^\/api/, "");
      const method = init.method ?? "GET";
      calls.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const queue = routes[`${method} ${path}`];
      const answer = queue && (queue.length > 1 ? queue.shift() : queue[0]);
      return respond(answer ?? { status: 404 });
    }),
  );
  webauthn.startAuthentication.mockReset();
  webauthn.browserSupportsWebAuthn.mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A stand-in for any page action marked MFA. */
function Action() {
  const [result, setResult] = useState("");
  async function run() {
    try {
      await api("/staff/made-up/role", { method: "PUT", body: { role: "support" } });
      setResult("done");
    } catch (error) {
      setResult(isMfaCancelled(error) ? "cancelled" : "failed");
    }
  }
  return (
    <>
      <button onClick={() => void run()}>Change role</button>
      <output>{result}</output>
    </>
  );
}

function renderAction() {
  render(
    <MfaPromptProvider>
      <Action />
    </MfaPromptProvider>,
  );
  return userEvent.setup();
}

const result = () => screen.getByRole("status").textContent;

describe("extra 2FA prompt", () => {
  it("opens on mfa_required; a code confirms it and the action is repeated once", async () => {
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    expect(await screen.findByRole("dialog", { name: "Confirm it's you" })).toBeTruthy();
    await user.type(screen.getByLabelText("6-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Confirm" }));

    await vi.waitFor(() => expect(result()).toBe("done"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`)).toEqual([
      "PUT /staff/made-up/role",
      "POST /auth/mfa",
      "PUT /staff/made-up/role",
    ]);
    expect(calls.find((c) => c.path === "/auth/mfa")?.body).toEqual({ code: "123456" });
  });

  it("a wrong code shows the API's message and keeps the dialog open", async () => {
    routes["POST /auth/mfa"] = [
      { status: 400, body: { error: { code: "wrong_code", message: "The code is not correct" } } },
      { status: 204 },
    ];
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await user.type(await screen.findByLabelText("6-digit code"), "111111");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The code is not correct");
    expect(screen.getByRole("dialog")).toBeTruthy();
    await user.type(screen.getByLabelText("6-digit code"), "222222");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await vi.waitFor(() => expect(result()).toBe("done"));
  });

  it("shows the API's message on too many attempts", async () => {
    routes["POST /auth/mfa"] = [
      {
        status: 429,
        body: { error: { code: "too_many_attempts", message: "Too many failed attempts" } },
      },
    ];
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await user.type(await screen.findByLabelText("6-digit code"), "111111");
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Too many failed attempts");
  });

  it("cancel closes it and the action ends quietly, without being repeated", async () => {
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(result()).toBe("cancelled"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.filter((c) => c.path === "/staff/made-up/role")).toHaveLength(1);
  });

  it("Escape also cancels", async () => {
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(result()).toBe("cancelled"));
  });

  it("offers no passkey when the person has none", async () => {
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await screen.findByRole("dialog");
    await vi.waitFor(() => expect(calls.some((c) => c.path === "/auth/passkeys")).toBe(true));
    expect(screen.queryByRole("button", { name: "Use a passkey" })).toBeNull();
  });

  it("confirms with a passkey when the person has one", async () => {
    routes["GET /auth/passkeys"] = [{ status: 200, body: { passkeys: [{ id: "p1" }] } }];
    routes["POST /auth/mfa/passkey/options"] = [{ status: 200, body: { challenge: "made-up" } }];
    routes["POST /auth/mfa/passkey"] = [{ status: 204 }];
    webauthn.startAuthentication.mockResolvedValue({ id: "made-up-credential" });
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await user.click(await screen.findByRole("button", { name: "Use a passkey" }));
    await vi.waitFor(() => expect(result()).toBe("done"));
    expect(calls.find((c) => c.path === "/auth/mfa/passkey")?.body).toEqual({
      response: { id: "made-up-credential" },
    });
  });

  it("a refused passkey shows the API's message and keeps the dialog open", async () => {
    routes["GET /auth/passkeys"] = [{ status: 200, body: { passkeys: [{ id: "p1" }] } }];
    routes["POST /auth/mfa/passkey/options"] = [{ status: 200, body: { challenge: "made-up" } }];
    routes["POST /auth/mfa/passkey"] = [
      { status: 400, body: { error: { code: "passkey_failed", message: "The passkey failed" } } },
    ];
    webauthn.startAuthentication.mockResolvedValue({ id: "made-up-credential" });
    const user = renderAction();
    await user.click(screen.getByRole("button", { name: "Change role" }));
    await user.click(await screen.findByRole("button", { name: "Use a passkey" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The passkey failed");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
