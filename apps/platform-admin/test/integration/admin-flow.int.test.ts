import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as proxy from "../../app/api/[...path]/route";
import { createTestDatabase, type TestDatabase } from "./database";
import { ADMIN_ORIGIN, type RunningApi, startPlatformApi } from "./platform-api";
import { authenticator } from "./totp";

// The whole path a person takes, through this app's /api proxy, against a real platform-api
// on a throwaway database. Every name, password and email here is made up.

const OWNER = {
  username: "made.up.owner",
  name: "Made-up Owner",
  email: "owner@example.test",
  password: "made-up owner passphrase",
};
const MEMBER = {
  username: "made.up.support",
  name: "Made-up Support",
  email: "support@example.test",
  password: "made-up support passphrase",
};

type Method = keyof typeof proxy;

/** One browser: its cookies, and requests through the proxy the way the app sends them. */
class Browser {
  readonly #cookies = new Map<string, string>();

  async call(method: Method, path: string, body?: unknown) {
    const headers = new Headers();
    // Browsers send Origin on every request that changes something.
    if (method !== "GET") headers.set("origin", ADMIN_ORIGIN);
    if (body !== undefined) headers.set("content-type", "application/json");
    if (this.#cookies.size > 0) {
      headers.set(
        "cookie",
        [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }
    const response = await proxy[method](
      new Request(`${ADMIN_ORIGIN}/api${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    for (const line of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = line.split(";");
      const [name = "", value = ""] = pair.trim().split(/=(.*)/s);
      const cleared = value === "" || attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
      if (cleared) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
    const text = await response.text();
    return {
      status: response.status,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  }

  hasCookie(name: string): boolean {
    return this.#cookies.has(name);
  }
}

/** The token part of a setup link, which looks like <admin origin>/setup/<token>. */
function tokenOf(link: string): string {
  const match = new RegExp(`^${ADMIN_ORIGIN}/setup/([^/\\s]+)$`).exec(link.trim());
  if (!match?.[1]) throw new Error("Not a setup link");
  return match[1];
}

/** Opens a setup link, sets the password and the app; returns the person's authenticator. */
async function finishSetup(browser: Browser, token: string, person: typeof OWNER) {
  const info = await browser.call("GET", `/auth/setup/${token}`);
  expect(info.status).toBe(200);
  expect(info.body).toMatchObject({ username: person.username, name: person.name });

  const password = await browser.call("POST", `/auth/setup/${token}/password`, {
    password: person.password,
  });
  expect(password.status).toBe(200);
  const nextCode = authenticator(String(password.body.otpauthUri));

  const totp = await browser.call("POST", `/auth/setup/${token}/totp`, { code: await nextCode() });
  expect(totp.status).toBe(204);
  return nextCode;
}

async function signIn(browser: Browser, person: typeof OWNER, nextCode: () => Promise<string>) {
  const first = await browser.call("POST", "/auth/sign-in", {
    username: person.username,
    password: person.password,
  });
  expect(first.status).toBe(200);
  const second = await browser.call("POST", "/auth/sign-in/code", {
    mfaToken: first.body.mfaToken,
    code: await nextCode(),
  });
  expect(second.status).toBe(200);
  expect(browser.hasCookie("platform_refresh")).toBe(true);
}

describe("admin app through its proxy, against a real platform-api", () => {
  let database: TestDatabase;
  let api: RunningApi;
  const secrets: string[] = [OWNER.password, MEMBER.password];

  beforeAll(async () => {
    database = await createTestDatabase();
    api = await startPlatformApi(database.url);
    process.env.PLATFORM_API_URL = api.url;
  });

  afterAll(async () => {
    delete process.env.PLATFORM_API_URL;
    await api?.stop();
    await database?.drop();
  });

  it("owner sets up and invites; the new person sets up; disabling them ends their session", async () => {
    // The first owner, made with the create-owner command.
    const printed = await api.createOwner([
      "--email",
      OWNER.email,
      "--username",
      OWNER.username,
      "--name",
      OWNER.name,
    ]);
    const ownerLink = /https?:\/\/\S+\/setup\/\S+/.exec(printed)?.[0];
    if (!ownerLink) throw new Error("create-owner printed no setup link");
    const ownerToken = tokenOf(ownerLink);
    secrets.push(ownerToken);

    const owner = new Browser();
    const ownerCode = await finishSetup(owner, ownerToken, OWNER);
    await signIn(owner, OWNER, ownerCode);

    const me = await owner.call("GET", "/auth/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ username: OWNER.username, role: "owner" });

    // Inviting needs a fresh 2FA code: refused first, then allowed after one.
    const invite = {
      username: MEMBER.username,
      name: MEMBER.name,
      email: MEMBER.email,
      role: "support",
    };
    const refused = await owner.call("POST", "/staff/invites", invite);
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ error: { code: "mfa_required" } });
    expect((await owner.call("POST", "/auth/mfa", { code: await ownerCode() })).status).toBe(204);
    const invited = await owner.call("POST", "/staff/invites", invite);
    expect(invited.status).toBe(201);
    const memberToken = tokenOf(String(invited.body.link));
    secrets.push(memberToken);

    // The new person, in their own browser.
    const member = new Browser();
    const memberCode = await finishSetup(member, memberToken, MEMBER);
    await signIn(member, MEMBER, memberCode);
    const memberMe = await member.call("GET", "/auth/me");
    expect(memberMe.status).toBe(200);
    expect(memberMe.body).toMatchObject({ username: MEMBER.username, role: "support" });

    // The owner disables them.
    const disabled = await owner.call("POST", `/staff/${String(invited.body.userId)}/disable`);
    expect(disabled.status).toBe(204);

    // Their next request fails, and so does the refresh the app tries before sign-in.
    expect((await member.call("GET", "/auth/me")).status).toBe(401);
    expect((await member.call("POST", "/auth/refresh")).status).toBe(401);
    // The owner carries on.
    expect((await owner.call("GET", "/auth/me")).status).toBe(200);
  });

  it("platform-api never wrote a password, setup token or setup address to its output", () => {
    const output = api.output();
    for (const secret of secrets) expect(output.includes(secret)).toBe(false);
    // Its startup list of routes names the pattern /auth/setup/:token; a request would not.
    expect(/\/auth\/setup\/(?!:token\b)/.test(output)).toBe(false);
  });
});
