import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  errorFrom,
  isMfaCancelled,
  MESSAGES,
  onSessionEnded,
  registerMfaPrompt,
} from "../lib/api.js";

type Answer = { status: number; body?: unknown };

/** A fake fetch that answers each call in turn and records what was asked. */
function fakeFetch(...answers: Answer[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...answers];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected call to ${url}`);
    const body = next.body === undefined ? null : JSON.stringify(next.body);
    return new Response(body, { status: next.status });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

let ended: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  ended = vi.fn<() => void>();
  onSessionEnded(ended);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api()", () => {
  it("calls the /api proxy, sends JSON and returns the JSON answer", async () => {
    const calls = fakeFetch({ status: 200, body: { ok: true } });
    await expect(api("/staff", { method: "POST", body: { a: 1 } })).resolves.toEqual({
      ok: true,
    });
    expect(calls[0]?.url).toBe("/api/staff");
    expect(calls[0]?.init).toMatchObject({
      method: "POST",
      body: '{"a":1}',
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
    });
  });

  it("returns undefined for 204", async () => {
    fakeFetch({ status: 204 });
    await expect(api("/staff/x/disable", { method: "POST" })).resolves.toBeUndefined();
  });

  it("on 401 refreshes once, then repeats the call", async () => {
    const calls = fakeFetch(
      { status: 401, body: { message: "Not signed in" } },
      { status: 204 },
      { status: 200, body: { id: "u1" } },
    );
    await expect(api("/auth/me")).resolves.toEqual({ id: "u1" });
    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      "GET /api/auth/me",
      "POST /api/auth/refresh",
      "GET /api/auth/me",
    ]);
    expect(ended).not.toHaveBeenCalled();
  });

  it("when the refresh fails, the session has ended: sign-in page", async () => {
    fakeFetch({ status: 401 }, { status: 401 });
    const error = await api("/auth/me").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: MESSAGES.sessionEnded });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("a second 401 after a good refresh also ends the session", async () => {
    const calls = fakeFetch({ status: 401 }, { status: 204 }, { status: 401 });
    await expect(api("/auth/me")).rejects.toMatchObject({ status: 401 });
    expect(calls).toHaveLength(3);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("calls that fail at the same moment share one refresh", async () => {
    const calls = fakeFetch(
      { status: 401 },
      { status: 401 },
      { status: 204 },
      { status: 200, body: 1 },
      { status: 200, body: 2 },
    );
    const results = await Promise.all([api("/a"), api("/b")]);
    expect(results.sort()).toEqual([1, 2]);
    expect(calls.filter((c) => c.url === "/api/auth/refresh")).toHaveLength(1);
  });

  it("calls without a session (sign-in, setup) never refresh or redirect on 401", async () => {
    const calls = fakeFetch({ status: 401, body: { message: "Sign-in failed" } });
    await expect(
      api("/auth/sign-in", { method: "POST", body: {}, session: false }),
    ).rejects.toMatchObject({ status: 401, code: null, message: "Sign-in failed" });
    expect(calls).toHaveLength(1);
    expect(ended).not.toHaveBeenCalled();
  });

  it("gives the API's code and message for refusals", async () => {
    fakeFetch({
      status: 409,
      body: { error: { code: "last_owner", message: "This is the last active owner" } },
    });
    await expect(api("/staff/x/disable", { method: "POST" })).rejects.toMatchObject({
      status: 409,
      code: "last_owner",
      message: "This is the last active owner",
    });
  });

  it("a network failure becomes a clear message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    await expect(api("/auth/me")).rejects.toMatchObject({ status: 0, message: MESSAGES.network });
  });
});

describe("errorFrom()", () => {
  it("reads both API error shapes, and falls back to a plain message", () => {
    expect(errorFrom(400, { message: "Sign-in failed" })).toMatchObject({
      code: null,
      message: "Sign-in failed",
    });
    expect(
      errorFrom(422, { error: { code: "invalid_input", message: "Bad", details: { x: 1 } } }),
    ).toMatchObject({ code: "invalid_input", message: "Bad", details: { x: 1 } });
    expect(errorFrom(500, "<html>")).toMatchObject({ message: MESSAGES.unexpected });
    expect(errorFrom(500, undefined)).toMatchObject({ message: MESSAGES.unexpected });
  });
});

describe("api() and the extra 2FA prompt", () => {
  const MFA = {
    status: 403,
    body: { error: { code: "mfa_required", message: "Confirm this action with a 2FA code first" } },
  };
  let unregister: (() => void) | undefined;

  afterEach(() => {
    unregister?.();
    unregister = undefined;
  });

  it("asks once, then repeats the call once", async () => {
    const prompt = vi.fn(async () => true);
    unregister = registerMfaPrompt(prompt);
    const calls = fakeFetch(MFA, { status: 204 });
    await expect(
      api("/staff/x/role", { method: "PUT", body: { role: "support" } }),
    ).resolves.toBeUndefined();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => `${c.init.method} ${c.url} ${String(c.init.body)}`)).toEqual([
      'PUT /api/staff/x/role {"role":"support"}',
      'PUT /api/staff/x/role {"role":"support"}',
    ]);
  });

  it("a cancelled prompt ends the call quietly (mfa_cancelled), without repeating it", async () => {
    unregister = registerMfaPrompt(async () => false);
    const calls = fakeFetch(MFA);
    const error = await api("/staff/x/role", { method: "PUT" }).catch((e: unknown) => e);
    expect(isMfaCancelled(error)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("never asks twice: a second mfa_required is an error", async () => {
    const prompt = vi.fn(async () => true);
    unregister = registerMfaPrompt(prompt);
    fakeFetch(MFA, MFA);
    await expect(api("/staff/x/role", { method: "PUT" })).rejects.toMatchObject({
      status: 403,
      code: "mfa_required",
    });
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("calls that need 2FA at the same moment share one prompt", async () => {
    let confirm: (value: boolean) => void = () => undefined;
    const prompt = vi.fn(() => new Promise<boolean>((resolve) => (confirm = resolve)));
    unregister = registerMfaPrompt(prompt);
    fakeFetch(MFA, MFA, { status: 204 }, { status: 204 });
    const both = Promise.all([api("/a", { method: "POST" }), api("/b", { method: "POST" })]);
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    confirm(true);
    await expect(both).resolves.toEqual([undefined, undefined]);
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it("a plain 403 forbidden is not a 2FA prompt", async () => {
    const prompt = vi.fn(async () => true);
    unregister = registerMfaPrompt(prompt);
    fakeFetch({ status: 403, body: { error: { code: "forbidden", message: "No access" } } });
    await expect(api("/staff")).rejects.toMatchObject({ code: "forbidden" });
    expect(prompt).not.toHaveBeenCalled();
  });

  it("without a registered prompt, mfa_required is returned as an error", async () => {
    fakeFetch(MFA);
    await expect(api("/staff/x/role", { method: "PUT" })).rejects.toMatchObject({
      code: "mfa_required",
    });
  });
});
