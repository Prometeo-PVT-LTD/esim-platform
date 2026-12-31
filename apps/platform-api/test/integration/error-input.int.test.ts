import { inspect } from "node:util";
import {
  Controller,
  Get,
  HttpException,
  type LoggerService,
  Module,
  Param,
  RequestTimeoutException,
} from "@nestjs/common";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { Public } from "../../src/modules/permissions/access.decorators.js";
import { newSshKey } from "../test-settings.js";
import { ADMIN_ORIGIN, type AuthApp, startAuthApp } from "./auth-app.js";

// An error answer, and our own log, never contain anything the caller sent: no values and no
// unknown field names. The names of fields we know may stay.

/** Made up. No part of it is a word that an answer could hold by chance. */
const MARKER = "purple-walrus-picnic";
/** Nest cuts the text it quotes, so a part of the marker counts as a leak too. */
const PARTS = Array.from({ length: MARKER.length - 3 }, (_, i) => MARKER.slice(i, i + 4));
const leaksIn = (text: string) => PARTS.filter((part) => text.includes(part));

const ID = "00000000-0000-4000-8000-000000000000";

/** Errors that Nest or a library could send, each with the marker in its text. */
const FOREIGN_ERRORS: Record<string, { code: string; make: () => unknown }> = {
  "401": { code: "unauthorized", make: () => new HttpException(MARKER, 401) },
  "403": { code: "forbidden", make: () => new HttpException(MARKER, 403) },
  "405": { code: "invalid_input", make: () => new HttpException(MARKER, 405) },
  "408": { code: "invalid_input", make: () => new RequestTimeoutException(MARKER) },
  "418": {
    code: "invalid_input",
    make: () => new HttpException({ statusCode: 418, message: MARKER, error: "Teapot" }, 418),
  },
  "429": {
    code: "too_many_attempts",
    make: () => new HttpException({ statusCode: 429, message: MARKER }, 429),
  },
  "502": { code: "internal_error", make: () => new HttpException(MARKER, 502) },
  "503": { code: "unavailable", make: () => new HttpException(MARKER, 503) },
  // What a library throws (http-errors): not one of Nest's own error classes.
  "507": {
    code: "internal_error",
    make: () => Object.assign(new Error(MARKER), { status: 507, statusCode: 507, expose: false }),
  },
  // Neither of our two shapes, although they look like them.
  "400": { code: "invalid_input", make: () => new HttpException({ message: [MARKER] }, 400) },
  "409": {
    code: "conflict",
    make: () => new HttpException({ error: MARKER, message: MARKER, statusCode: 409 }, 409),
  },
  "422": {
    code: "invalid_input",
    make: () => new HttpException({ error: { message: MARKER } }, 422),
  },
  "404": {
    code: "not_found",
    make: () =>
      new HttpException({ error: { code: "x", message: "x" }, statusCode: 404, path: MARKER }, 404),
  },
};

@Controller("foreign-errors")
class ForeignErrorsController {
  @Get(":status")
  @Public()
  fail(@Param("status") status: string) {
    throw FOREIGN_ERRORS[status]!.make();
  }
}

@Module({ controllers: [ForeignErrorsController] })
class ForeignErrorsModule {}

/** Keeps everything that is logged, with every property of an error, hidden ones too. */
class LogRecorder implements LoggerService {
  text = "";
  readonly #add = (...parts: unknown[]) => {
    for (const part of parts) {
      this.text += `${typeof part === "string" ? part : inspect(part, { depth: null, showHidden: true })}\n`;
    }
  };
  log = this.#add;
  error = this.#add;
  warn = this.#add;
  debug = this.#add;
  verbose = this.#add;
  fatal = this.#add;
}

type Jar = Record<string, string>;

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: unknown;
}

let t: AuthApp;
let url: string;
/** Signed in as an owner, with and without a fresh 2FA code. */
let withMfa: Jar;
let withoutMfa: Jar;
const logs = new LogRecorder();
let counter = 0;
const next = () => (counter += 1);

beforeAll(async () => {
  t = await startAuthApp({ imports: [ForeignErrorsModule] });
  t.app.useLogger(logs);
  url = await t.app.getUrl();
  const [first, second] = [
    await t.createStaff({ role: "owner" }),
    await t.createStaff({ role: "owner" }),
  ];
  withoutMfa = await t.signIn(first, "198.18.60.1");
  withMfa = await t.signIn(second, "198.18.60.2");
  t.clock.advance({ seconds: 30 });
  const confirmed = await t.post("/auth/mfa", { code: second.code() }, { cookies: withMfa });
  expect(confirmed.status).toBe(204);
});

afterAll(async () => {
  await t?.close();
});

beforeEach(() => {
  logs.text = "";
});

/** Sends the body exactly as given, so it can be broken. */
async function send(
  method: string,
  path: string,
  body?: string,
  options: { headers?: Record<string, string>; jar?: Jar } = {},
): Promise<Answer> {
  const response = await fetch(`${url}${path}`, {
    method,
    body,
    headers: {
      origin: ADMIN_ORIGIN,
      "content-type": "application/json",
      "x-forwarded-for": `198.18.61.${next()}`,
      cookie: Object.entries(options.jar ?? withMfa)
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
      ...options.headers,
    },
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as unknown };
}

function expectNoLeak(answer: Answer): void {
  expect({ leaks: leaksIn(answer.text), answer: answer.text }).toEqual({
    leaks: [],
    answer: answer.text,
  });
  expect(leaksIn(logs.text)).toEqual([]);
}

/** The status, our standard shape with this code and a text, and nothing else. */
function expectFixed(answer: Answer, status: number, code: string): void {
  expectNoLeak(answer);
  expect(answer.status).toBe(status);
  expect(answer.body).toEqual({ error: { code, message: expect.any(String) as string } });
}

const plan = (changes: Record<string, unknown> = {}) => ({
  code: `ERR_${next()}`,
  name: "Starter",
  price: "10",
  billingInterval: "monthly",
  isolationTier: "dedicated_server",
  maxSubResellers: 1,
  maxEsims: 1,
  maxUsers: 1,
  maxPackageTemplates: 1,
  maxStorageGb: 1,
  ...changes,
});

const newTenant = (changes: Record<string, unknown> = {}) => ({
  name: "Made Up",
  slug: "madeup",
  ownerName: "Made Up",
  ownerEmail: "made.up@example.com",
  planId: ID,
  yesimToken: "made-up",
  sftpHost: "sftp.example.com",
  sftpUsername: "made-up",
  sftpPassword: "made-up",
  ...changes,
});

const sftpLogin = (changes: Record<string, unknown> = {}) => ({
  sftpHost: "sftp.example.com",
  sftpUsername: "made-up",
  sftpPassword: "made-up",
  ...changes,
});

/** One route for each of the ways a body is checked. */
const ROUTES = [
  ["sign-in", "POST", "/auth/sign-in"],
  ["passkey", "POST", "/auth/sign-in/passkey/options"],
  ["staff", "PATCH", `/staff/${ID}`],
  ["tenant", "PATCH", `/tenants/${ID}`],
  ["plan", "POST", "/plans"],
  ["new tenant", "POST", "/tenants"],
  ["new token", "PUT", `/tenants/${ID}/yesim-token`],
  ["new login", "PUT", `/tenants/${ID}/sftp-login`],
] as const;

describe("a broken JSON body", () => {
  it.each(ROUTES)("%s route: 400 with a fixed text", async (_name, method, path) => {
    expectFixed(await send(method, path, `{"password": ${MARKER}}`), 400, "invalid_input");
  });
});

describe("an unknown field whose name is the marker", () => {
  const UNKNOWN_FIELD = {
    error: {
      code: "invalid_input",
      message: "The request body is not valid",
      details: { problems: [{ path: "", message: "Unknown field" }] },
    },
  };

  it.each([
    ["tenant", "PATCH", `/tenants/${ID}`, {}],
    ["plan", "POST", "/plans", plan()],
    ["new tenant", "POST", "/tenants", newTenant()],
    ["new token", "PUT", `/tenants/${ID}/yesim-token`, { yesimToken: "made-up" }],
    ["new login", "PUT", `/tenants/${ID}/sftp-login`, sftpLogin()],
  ])("%s route: 422 without the name", async (_name, method, path, body) => {
    const answer = await send(method, path, JSON.stringify({ ...body, [MARKER]: 1 }));
    expectNoLeak(answer);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual(UNKNOWN_FIELD);
  });

  it("staff route: ignored, and the name is not repeated", async () => {
    const answer = await send("PATCH", `/staff/${ID}`, JSON.stringify({ [MARKER]: 1 }));
    expectNoLeak(answer);
    expect(answer.status).toBe(422);
  });

  it.each([
    ["sign-in", "/auth/sign-in", { username: "made-up-nobody", password: "made-up" }],
    ["passkey", "/auth/sign-in/passkey/options", { mfaToken: "made-up" }],
  ])("%s route: ignored, so the sign-in fails as usual", async (_name, path, body) => {
    const answer = await send("POST", path, JSON.stringify({ ...body, [MARKER]: 1 }));
    expectNoLeak(answer);
    expect([answer.status, answer.text]).toEqual([401, '{"message":"Sign-in failed"}']);
  });

  it("in the query: 422 without the name", async () => {
    const answer = await send("GET", `/tenants?${MARKER}=1`);
    expectNoLeak(answer);
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({
      error: { details: { problems: [{ path: "", message: "Unknown field" }] } },
    });
  });
});

describe("a wrong value in a known field", () => {
  const problemsAt = (path: string) => [{ path, message: expect.any(String) as string }];

  it("sign-in route: 400 in the older shape, with the field's name", async () => {
    const body = JSON.stringify({ username: [MARKER], password: "made-up" });
    const answer = await send("POST", "/auth/sign-in", body);
    expectNoLeak(answer);
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({
      message: "The request body is not valid",
      problems: problemsAt("username"),
    });
  });

  it.each([
    ["passkey", "POST", "/auth/sign-in/passkey/options", { mfaToken: [MARKER] }, "mfaToken"],
    ["staff", "PATCH", `/staff/${ID}`, { email: MARKER }, "email"],
    ["tenant", "PATCH", `/tenants/${ID}`, { ownerEmail: MARKER }, "ownerEmail"],
    ["plan", "POST", "/plans", plan({ billingInterval: MARKER }), "billingInterval"],
    ["token", "POST", "/tenants", newTenant({ yesimToken: `${MARKER} x` }), "yesimToken"],
    ["password", "POST", "/tenants", newTenant({ sftpPassword: `${MARKER}\n` }), "sftpPassword"],
    ["key", "POST", "/tenants", newTenant({ sftpPassword: undefined, sftpKey: MARKER }), "sftpKey"],
    ["new token", "PUT", `/tenants/${ID}/yesim-token`, { yesimToken: `${MARKER} x` }, "yesimToken"],
    [
      "new password",
      "PUT",
      `/tenants/${ID}/sftp-login`,
      sftpLogin({ sftpPassword: `${MARKER}\n` }),
      "sftpPassword",
    ],
    [
      "new key",
      "PUT",
      `/tenants/${ID}/sftp-login`,
      sftpLogin({ sftpPassword: undefined, sftpKey: newSshKey() + MARKER }),
      "sftpKey",
    ],
    [
      "new fingerprint",
      "PUT",
      `/tenants/${ID}/sftp-login`,
      sftpLogin({ sftpHostKeyFingerprint: `SHA256:${MARKER}` }),
      "sftpHostKeyFingerprint",
    ],
    [
      "text after the key",
      "POST",
      "/tenants",
      newTenant({ sftpPassword: undefined, sftpKey: newSshKey() + MARKER }),
      "sftpKey",
    ],
  ])("%s route: 422 with the field's name", async (_name, method, path, body, field) => {
    const answer = await send(method, path, JSON.stringify(body));
    expectNoLeak(answer);
    expect(answer.status).toBe(422);
    expect(answer.body).toEqual({
      error: {
        code: "invalid_input",
        message: "The request body is not valid",
        details: { problems: problemsAt(field) },
      },
    });
  });
});

describe("other parts of a request", () => {
  it("a real invite token in an unknown URL: 404 with a fixed text", async () => {
    const invited = await send(
      "POST",
      "/staff/invites",
      JSON.stringify({
        username: "error.input.invited",
        name: "Made Up",
        email: "error.input.invited@example.com",
        role: "support",
      }),
    );
    expect(invited.status).toBe(201);
    const token = (invited.body as { link: string }).link.split("/setup/")[1]!;
    // The admin app's own address of the link, and a mistyped step.
    for (const path of [`/setup/${token}`, `/auth/setup/${token}/pasword`]) {
      const answer = await send("POST", path, "{}");
      expect(answer.text).not.toContain(token);
      expect(logs.text).not.toContain(token);
      expectFixed(answer, 404, "not_found");
    }
  });

  it("a marker in the query of an unknown URL: 404 with a fixed text", async () => {
    expectFixed(await send("GET", `/no-such-path?token=${MARKER}`), 404, "not_found");
  });

  it("an address that cannot be decoded: 400 with a fixed text", async () => {
    expectFixed(await send("GET", `/plans/${MARKER}%E0%A4%A`), 400, "invalid_input");
  });

  it.each([
    ["charset", { "content-type": `application/json; charset=${MARKER}` }],
    ["encoding", { "content-encoding": MARKER }],
  ])("an unknown %s: 415 with a fixed text", async (_name, headers) => {
    const answer = await send("POST", "/plans", "{}", { headers });
    // Node or the parser may change the case of a header's value.
    expect(answer.text.toLowerCase()).not.toContain(MARKER.toLowerCase());
    expectFixed(answer, 415, "invalid_input");
  });

  it("a body that is too large: 413 with a fixed text", async () => {
    const body = JSON.stringify({ name: MARKER.repeat(20_000) });
    expectFixed(await send("POST", "/plans", body), 413, "invalid_input");
  });
});

describe("an HTTP error that is not in one of our two shapes", () => {
  it.each(Object.entries(FOREIGN_ERRORS))("%s: a fixed text", async (status, { code }) => {
    expectFixed(await send("GET", `/foreign-errors/${status}`), Number(status), code);
  });
});

describe("an unexpected error", () => {
  /** Makes a real route fail with this, after the change and before the audit row is saved. */
  async function failWith(error: unknown): Promise<{ answer: Answer; requestId: string }> {
    const requestId = `error-input-${next()}`;
    const writer = t.app.get(AuditWriter);
    const append = writer.append.bind(writer);
    writer.append = () => Promise.reject(error as Error);
    try {
      const headers = { "x-request-id": requestId };
      return {
        answer: await send("POST", "/plans", JSON.stringify(plan()), { headers }),
        requestId,
      };
    } finally {
      writer.append = append;
    }
  }

  class MadeUpError extends Error {}

  it("answers 500 with a fixed text, and logs the class, the request id and the frames", async () => {
    const { answer, requestId } = await failWith(new MadeUpError(`Invalid value ${MARKER}`));
    expectFixed(answer, 500, "internal_error");
    expect(logs.text).toContain("MadeUpError");
    expect(logs.text).toContain(requestId);
    expect(logs.text).toMatch(/^\s+at .*error-input\.int\.test\.ts:\d+:\d+/m);
  });

  it("logs the code when there is one, and none of the error's other data", async () => {
    const error = Object.assign(new MadeUpError("made-up"), {
      code: "P2010",
      meta: { value: MARKER },
    });
    expectFixed((await failWith(error)).answer, 500, "internal_error");
    expect(logs.text).toContain("P2010");
  });

  it("does not log the message of its cause, at any depth", async () => {
    const deepest = new Error(`deepest ${MARKER}`);
    const cause = new Error("made-up", { cause: deepest });
    const { answer } = await failWith(new MadeUpError("made-up", { cause }));
    expectFixed(answer, 500, "internal_error");
  });

  it("does not take a line of the message for a stack frame", async () => {
    const message = `first line\n    at ${MARKER} (/made/up.js:1:1)\nlast line ${MARKER}`;
    const { answer } = await failWith(new MadeUpError(message));
    expectFixed(answer, 500, "internal_error");
  });

  it("does not log a thrown value that is not an Error", async () => {
    expectFixed((await failWith(MARKER)).answer, 500, "internal_error");
    expectFixed((await failWith({ value: MARKER })).answer, 500, "internal_error");
  });
});

describe("our own errors stay exactly the same", () => {
  it("401 without a session", async () => {
    const answer = await send("GET", "/plans", undefined, { jar: {} });
    expect([answer.status, answer.text]).toEqual([401, '{"message":"Not signed in"}']);
  });

  it("401 for a failed sign-in", async () => {
    const body = JSON.stringify({ username: "made-up-nobody", password: MARKER });
    const answer = await send("POST", "/auth/sign-in", body, { jar: {} });
    expect([answer.status, answer.text]).toEqual([401, '{"message":"Sign-in failed"}']);
  });

  it("403 mfa_required", async () => {
    const answer = await send("POST", "/staff/invites", "{}", { jar: withoutMfa });
    expect([answer.status, answer.text]).toEqual([
      403,
      '{"error":{"code":"mfa_required","message":"Confirm this action with a 2FA code first"}}',
    ]);
  });

  it("404 for a setup link that is not valid", async () => {
    const answer = await send("GET", `/auth/setup/${MARKER}`);
    expect([answer.status, answer.text]).toEqual([
      404,
      '{"message":"This setup link is not valid"}',
    ]);
  });

  it("409 for a plan code that is taken", async () => {
    const body = JSON.stringify(plan());
    expect((await send("POST", "/plans", body)).status).toBe(201);
    const answer = await send("POST", "/plans", body);
    expect([answer.status, answer.text]).toEqual([
      409,
      '{"error":{"code":"conflict","message":"Another plan already has this code"}}',
    ]);
  });
});
