// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PASSWORD_MESSAGES } from "../components/setup/SetPassword.js";
import { SETUP_MESSAGES, SetupFlow } from "../components/setup/SetupFlow.js";

const TOKEN = "made-up-setup-token";
const URI =
  "otpauth://totp/eSIM%20Platform%3Amade.up?secret=MADEUPKEYMADEUPKEYMADEUPKEY234&issuer=eSIM+Platform";
const INFO = { username: "made.up", name: "Made-up Person", step: "password" };

type Route = (body: unknown) => { status: number; body?: unknown };
let routes: Record<string, Route>;
let calls: { method: string; path: string; body: unknown }[];

function respond(status: number, body?: unknown) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

beforeEach(() => {
  window.history.replaceState(null, "", `/setup/${TOKEN}`);
  calls = [];
  routes = {
    [`GET /auth/setup/${TOKEN}`]: () => ({ status: 200, body: INFO }),
    [`POST /auth/setup/${TOKEN}/password`]: () => ({ status: 200, body: { otpauthUri: URI } }),
    [`POST /auth/setup/${TOKEN}/totp`]: () => ({ status: 204 }),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(/^\/api/, "");
      const method = init.method ?? "GET";
      const body = init.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
      calls.push({ method, path, body });
      const route = routes[`${method} ${path}`];
      if (!route) return respond(404, { message: "This setup link is not valid" });
      const answer = route(body);
      return respond(answer.status, answer.body);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function choosePassword(password = "a made-up long phrase", repeat = password) {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("New password"), password);
  await user.type(screen.getByLabelText("Repeat the password"), repeat);
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return user;
}

describe("setup link", () => {
  it("takes the token out of the address bar as soon as the page loads", async () => {
    render(<SetupFlow token={TOKEN} />);
    await screen.findByText("Welcome, Made-up Person");
    expect(window.location.pathname).toBe("/setup");
    expect(window.location.href).not.toContain(TOKEN);
  });

  it("password, then the QR code and key, then a code: the account is ready", async () => {
    render(<SetupFlow token={TOKEN} />);
    expect(screen.getByRole("status").textContent).toContain("Checking");
    const user = await choosePassword();

    expect(await screen.findByRole("img", { name: /QR code/ })).toBeTruthy();
    expect(screen.getByText("MADE UPKE YMAD EUPK EYMA DEUP KEY2 34")).toBeTruthy();
    await user.type(screen.getByLabelText("Code from the app"), "123456");
    await user.click(screen.getByRole("button", { name: "Finish setup" }));

    expect(await screen.findByText("You're all set")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to sign-in" }).getAttribute("href")).toBe(
      "/sign-in",
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /auth/setup/${TOKEN}`,
      `POST /auth/setup/${TOKEN}/password`,
      `POST /auth/setup/${TOKEN}/totp`,
    ]);
    expect(calls[1]?.body).toEqual({ password: "a made-up long phrase" });
    expect(calls[2]?.body).toEqual({ code: "123456" });
  });

  it("shows the invalid-link page for an unknown, expired or used link", async () => {
    routes[`GET /auth/setup/${TOKEN}`] = () => ({
      status: 404,
      body: { message: "This setup link is not valid" },
    });
    render(<SetupFlow token={TOKEN} />);
    expect(await screen.findByText("This setup link doesn't work")).toBeTruthy();
  });

  it("checks the password rules before sending", async () => {
    render(<SetupFlow token={TOKEN} />);
    await choosePassword("too short");
    expect((await screen.findByRole("alert")).textContent).toBe(PASSWORD_MESSAGES.tooShort);
    expect(calls).toHaveLength(1);
  });

  it("checks that both passwords match", async () => {
    render(<SetupFlow token={TOKEN} />);
    await choosePassword("a made-up long phrase", "a different long phrase");
    expect((await screen.findByRole("alert")).textContent).toBe(PASSWORD_MESSAGES.mismatch);
    expect(calls).toHaveLength(1);
  });

  it("shows the API's message for a wrong code and lets the person try again", async () => {
    let first = true;
    routes[`POST /auth/setup/${TOKEN}/totp`] = () => {
      if (!first) return { status: 204 };
      first = false;
      return { status: 400, body: { message: "The code is not correct" } };
    };
    render(<SetupFlow token={TOKEN} />);
    const user = await choosePassword();
    await user.type(await screen.findByLabelText("Code from the app"), "111111");
    await user.click(screen.getByRole("button", { name: "Finish setup" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The code is not correct");
    await user.type(screen.getByLabelText("Code from the app"), "222222");
    await user.click(screen.getByRole("button", { name: "Finish setup" }));
    expect(await screen.findByText("You're all set")).toBeTruthy();
  });

  it("shows the API's message when too many codes were wrong", async () => {
    routes[`POST /auth/setup/${TOKEN}/totp`] = () => ({
      status: 429,
      body: { message: "Too many failed attempts. Try again in 15 minutes." },
    });
    render(<SetupFlow token={TOKEN} />);
    const user = await choosePassword();
    await user.type(await screen.findByLabelText("Code from the app"), "111111");
    await user.click(screen.getByRole("button", { name: "Finish setup" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Too many failed attempts. Try again in 15 minutes.",
    );
  });

  it("reopened after the password was set: asks for the code and explains the QR is gone", async () => {
    routes[`GET /auth/setup/${TOKEN}`] = () => ({ status: 200, body: { ...INFO, step: "code" } });
    render(<SetupFlow token={TOKEN} />);
    expect(await screen.findByText(SETUP_MESSAGES.qrGone)).toBeTruthy();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(screen.getByLabelText("Code from the app")).toBeTruthy();
  });

  it("a link that stops working midway shows the invalid-link page", async () => {
    routes[`POST /auth/setup/${TOKEN}/password`] = () => ({
      status: 404,
      body: { message: "This setup link is not valid" },
    });
    render(<SetupFlow token={TOKEN} />);
    await choosePassword();
    expect(await screen.findByText("This setup link doesn't work")).toBeTruthy();
  });

  it("without a token (after a reload) asks to open the link again", () => {
    render(<SetupFlow token={null} />);
    expect(screen.getByRole("alert").textContent).toBe(SETUP_MESSAGES.noToken);
    expect(calls).toHaveLength(0);
  });
});
