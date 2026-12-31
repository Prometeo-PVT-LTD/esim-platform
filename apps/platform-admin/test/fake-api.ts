import { vi } from "vitest";

export interface Answer {
  readonly status: number;
  readonly body?: unknown;
}

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

/**
 * Replaces fetch with a fake platform API. Each route ("GET /auth/me") has a list of
 * answers: they are given in turn, and the last one keeps being given. Unknown routes: 404.
 */
export function fakeApi(routes: Record<string, Answer[]>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = url.replace(/^\/api/, "");
      const method = init.method ?? "GET";
      calls.push({
        method,
        path,
        body: init.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
      });
      const queue = routes[`${method} ${path}`];
      const answer = queue && (queue.length > 1 ? queue.shift() : queue[0]);
      const { status, body } = answer ?? { status: 404 };
      return new Response(body === undefined ? null : JSON.stringify(body), { status });
    }),
  );
  return {
    calls,
    /** Calls other than GET, as "METHOD /path". */
    changes: () => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path}`),
    set(route: string, answers: Answer[]) {
      routes[route] = answers;
    },
  };
}

export const MFA_REQUIRED: Answer = {
  status: 403,
  body: { error: { code: "mfa_required", message: "Confirm this action with a 2FA code first" } },
};

export function refusal(status: number, code: string, message: string): Answer {
  return { status, body: { error: { code, message } } };
}

export const ME = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Made-up Owner",
  username: "made.up.owner",
  role: "owner",
  permissions: [
    "platform_user.view",
    "platform_user.create",
    "platform_user.update",
    "platform_user.role.change",
    "platform_user.disable",
    "platform_user.enable",
    "platform_user.unlock",
    "platform_account.password.change",
    "platform_account.2fa.update",
    "platform_account.passkey.add",
    "platform_account.passkey.remove",
  ].map((code) => ({ code, requiresMfa: false })),
  mfaVerifiedUntil: null,
};
