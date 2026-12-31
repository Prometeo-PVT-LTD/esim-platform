// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_MESSAGES, SignInFlow } from "../components/sign-in/SignInFlow.js";
import { MESSAGES } from "../lib/api.js";
import { PASSKEY_NOT_USED } from "../lib/passkeys.js";

const webauthn = vi.hoisted(() => ({
  startAuthentication: vi.fn(),
  browserSupportsWebAuthn: vi.fn(() => true),
}));
vi.mock("@simplewebauthn/browser", () => ({
  ...webauthn,
  startRegistration: vi.fn(),
}));

const TOKEN = "made-up-step-token";
const OPTIONS = { challenge: "made-up-challenge", allowCredentials: [] };
const ANSWER = { id: "made-up-credential", type: "public-key" };

type Route = (body: unknown) => { status: number; body?: unknown };

let routes: Record<string, Route>;
let calls: { path: string; body: unknown }[];
let assign: ReturnType<typeof vi.fn<(url: string) => void>>;

function respond(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

beforeEach(() => {
  calls = [];
  routes = {
    "/auth/sign-in": () => ({ status: 200, body: { mfaToken: TOKEN } }),
    "/auth/sign-in/passkey/options": () => ({
      status: 409,
      body: { error: { code: "no_passkey", message: "You have no passkey" } },
    }),
    "/auth/sign-in/code": () => ({ status: 200, body: { user: { id: "u1" } } }),
    "/auth/sign-in/passkey": () => ({ status: 200, body: { user: { id: "u1" } } }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(/^\/api/, "");
      const body = init.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      calls.push({ path, body });
      const route = routes[path];
      if (!route) return respond(404);
      const answer = route(body);
      return respond(answer.status, answer.body);
    }),
  );
  assign = vi.fn<(url: string) => void>();
  vi.stubGlobal("location", { ...window.location, assign });
  webauthn.startAuthentication.mockReset();
  webauthn.browserSupportsWebAuthn.mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function passwordStep(user = userEvent.setup()) {
  await user.type(screen.getByLabelText("Username"), "made.up.user");
  await user.type(screen.getByLabelText("Password"), "made-up-password");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return user;
}

describe("sign-in", () => {
  it("password, then a code: signs in and opens the home page", async () => {
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.type(await screen.findByLabelText("6-digit code"), "123 456");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(calls).toEqual([
      { path: "/auth/sign-in", body: { username: "made.up.user", password: "made-up-password" } },
      { path: "/auth/sign-in/passkey/options", body: { mfaToken: TOKEN } },
      { path: "/auth/sign-in/code", body: { mfaToken: TOKEN, code: "123456" } },
    ]);
  });

  it("shows the API's generic message when the password step fails, and stays there", async () => {
    routes["/auth/sign-in"] = () => ({ status: 401, body: { message: "Sign-in failed" } });
    render(<SignInFlow />);
    await passwordStep();
    expect((await screen.findByRole("alert")).textContent).toBe("Sign-in failed");
    expect(screen.getByLabelText("Username")).toBeTruthy();
    // No refresh attempt: a 401 here is an answer, not an ended session.
    expect(calls.map((c) => c.path)).toEqual(["/auth/sign-in"]);
  });

  it("explains the per-network limit on 429", async () => {
    routes["/auth/sign-in"] = () => ({ status: 429, body: { message: "Sign-in failed" } });
    render(<SignInFlow />);
    await passwordStep();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Sign-in failed");
    expect(alert.textContent).toContain(SIGN_IN_MESSAGES.rateLimited);
  });

  it("a wrong code shows the generic message and lets the person try again", async () => {
    let first = true;
    routes["/auth/sign-in/code"] = () => {
      if (first) {
        first = false;
        return { status: 401, body: { message: "Sign-in failed" } };
      }
      return { status: 200, body: {} };
    };
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.type(await screen.findByLabelText("6-digit code"), "111111");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Sign-in failed");
    await user.type(screen.getByLabelText("6-digit code"), "222222");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
  });

  it("offers no passkey when the person has none", async () => {
    render(<SignInFlow />);
    await passwordStep();
    await screen.findByLabelText("6-digit code");
    expect(screen.queryByRole("button", { name: "Use a passkey" })).toBeNull();
  });

  it("offers no passkey when the browser can't use them, without asking the API", async () => {
    webauthn.browserSupportsWebAuthn.mockReturnValue(false);
    render(<SignInFlow />);
    await passwordStep();
    await screen.findByLabelText("6-digit code");
    expect(screen.queryByRole("button", { name: "Use a passkey" })).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(["/auth/sign-in"]);
  });

  it("signs in with a passkey, using new options for the attempt", async () => {
    routes["/auth/sign-in/passkey/options"] = () => ({ status: 200, body: OPTIONS });
    webauthn.startAuthentication.mockResolvedValue(ANSWER);
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.click(await screen.findByRole("button", { name: "Use a passkey" }));

    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    expect(webauthn.startAuthentication).toHaveBeenCalledWith({ optionsJSON: OPTIONS });
    expect(calls.map((c) => c.path)).toEqual([
      "/auth/sign-in",
      "/auth/sign-in/passkey/options",
      "/auth/sign-in/passkey/options",
      "/auth/sign-in/passkey",
    ]);
    expect(calls.at(-1)?.body).toEqual({ mfaToken: TOKEN, response: ANSWER });
  });

  it("a cancelled passkey prompt says so and sends nothing to the API", async () => {
    routes["/auth/sign-in/passkey/options"] = () => ({ status: 200, body: OPTIONS });
    webauthn.startAuthentication.mockRejectedValue(new Error("NotAllowedError"));
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.click(await screen.findByRole("button", { name: "Use a passkey" }));
    expect((await screen.findByRole("alert")).textContent).toBe(PASSKEY_NOT_USED);
    expect(calls.some((c) => c.path === "/auth/sign-in/passkey")).toBe(false);
    expect(screen.getByLabelText("6-digit code")).toBeTruthy();
  });

  it("a refused passkey shows the generic message", async () => {
    routes["/auth/sign-in/passkey/options"] = () => ({ status: 200, body: OPTIONS });
    routes["/auth/sign-in/passkey"] = () => ({ status: 401, body: { message: "Sign-in failed" } });
    webauthn.startAuthentication.mockResolvedValue(ANSWER);
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.click(await screen.findByRole("button", { name: "Use a passkey" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Sign-in failed");
  });

  it("after 5 minutes on the second step, goes back to the password step", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<SignInFlow />);
    await passwordStep(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
    await screen.findByLabelText("6-digit code");
    await act(async () => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(screen.getByLabelText("Username")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(SIGN_IN_MESSAGES.stepExpired);
  });

  it("start over returns to the password step", async () => {
    render(<SignInFlow />);
    const user = await passwordStep();
    await user.click(await screen.findByRole("button", { name: "Start over" }));
    expect(screen.getByLabelText("Username")).toBeTruthy();
  });

  it("says the session has ended when sent here for that", () => {
    render(<SignInFlow ended />);
    expect(screen.getByRole("status").textContent).toBe(MESSAGES.sessionEnded);
  });
});
