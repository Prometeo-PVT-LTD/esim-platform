/**
 * The one way pages talk to the platform API: always through this app's /api proxy, so the
 * session cookies (HTTP-only) never reach page JavaScript.
 *
 * - A 401 on a signed-in call tries POST /auth/refresh once (shared by calls running at the
 *   same moment), then repeats the call. If that fails too, the session has ended: the
 *   browser goes to the sign-in page with "Your session has ended".
 * - A 403 mfa_required opens the extra 2FA prompt (registered by the signed-in layout).
 *   Once a code or passkey is confirmed, the call is repeated once; if the person cancels,
 *   the call ends with an ApiError whose code is "mfa_cancelled" (show nothing for it).
 * - Errors come back as ApiError with the API's own message, shown as it is.
 */

/** Where the browser goes when the session has ended. */
export const SESSION_ENDED_URL = "/sign-in?ended=1";

export const MESSAGES = {
  network: "Could not reach the admin server. Check your connection and try again.",
  unexpected: "Something went wrong. Try again.",
  sessionEnded: "Your session has ended. Sign in again.",
  mfaCancelled: "The action was not confirmed.",
} as const;

/** An answer that was not 2xx, with the API's code (if any) and message. */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface ApiOptions {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Sent as JSON. */
  readonly body?: unknown;
  /**
   * False for calls made without a session (sign-in, setup): a 401 there is an answer, not
   * an ended session, so no refresh and no redirect.
   */
  readonly session?: boolean;
}

/** Opens the extra 2FA prompt; resolves true once confirmed, false if cancelled. */
export type MfaPrompt = () => Promise<boolean>;

interface Handlers {
  sessionEnded: () => void;
  mfaPrompt: MfaPrompt | null;
}

const handlers: Handlers = {
  sessionEnded: () => window.location.assign(SESSION_ENDED_URL),
  mfaPrompt: null,
};

/** For tests: what happens when the session has ended. */
export function onSessionEnded(handler: () => void): void {
  handlers.sessionEnded = handler;
}

/**
 * Registers the extra 2FA prompt (the signed-in layout does this). Returns a function that
 * removes it again. Calls that need 2FA at the same moment share one prompt.
 */
export function registerMfaPrompt(prompt: MfaPrompt): () => void {
  let open: Promise<boolean> | null = null;
  const shared: MfaPrompt = () => {
    open ??= prompt().finally(() => {
      open = null;
    });
    return open;
  };
  handlers.mfaPrompt = shared;
  return () => {
    if (handlers.mfaPrompt === shared) handlers.mfaPrompt = null;
  };
}

/** True for the error of an action whose 2FA prompt was cancelled: show nothing for it. */
export function isMfaCancelled(error: unknown): boolean {
  return error instanceof ApiError && error.code === "mfa_cancelled";
}

function send(path: string, options: ApiOptions): Promise<Response> {
  const hasBody = options.body !== undefined;
  return fetch(`/api${path}`, {
    method: options.method ?? "GET",
    headers: hasBody ? { "Content-Type": "application/json" } : undefined,
    body: hasBody ? JSON.stringify(options.body) : undefined,
    credentials: "same-origin",
    cache: "no-store",
  });
}

let refreshing: Promise<boolean> | null = null;

/** One refresh at a time: calls that fail together wait for the same one. */
function refreshOnce(): Promise<boolean> {
  refreshing ??= send("/auth/refresh", { method: "POST" })
    .then((response) => response.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The API has two error shapes: {"message"} (sign-in, setup, the proxy) and
 * {"error":{"code","message","details"}} (everything newer).
 */
export function errorFrom(status: number, body: unknown): ApiError {
  if (body && typeof body === "object") {
    const shaped = (body as { error?: unknown }).error;
    if (shaped && typeof shaped === "object") {
      const { code, message, details } = shaped as {
        code?: unknown;
        message?: unknown;
        details?: unknown;
      };
      return new ApiError(
        status,
        typeof code === "string" ? code : null,
        typeof message === "string" ? message : MESSAGES.unexpected,
        details,
      );
    }
    const message = (body as { message?: unknown }).message;
    if (typeof message === "string") return new ApiError(status, null, message);
  }
  return new ApiError(status, null, MESSAGES.unexpected);
}

async function attempt(path: string, options: ApiOptions): Promise<Response> {
  try {
    return await send(path, options);
  } catch {
    throw new ApiError(0, "network", MESSAGES.network);
  }
}

/** One call with the session rules: refresh once on 401, then give up. */
async function signedInAttempt(path: string, options: ApiOptions): Promise<Response> {
  let response = await attempt(path, options);
  if (response.status === 401 && options.session !== false) {
    if (await refreshOnce()) response = await attempt(path, options);
    if (response.status === 401) {
      handlers.sessionEnded();
      throw new ApiError(401, "session_ended", MESSAGES.sessionEnded);
    }
  }
  return response;
}

/** Calls the API at `path` (e.g. "/auth/me"). Resolves with the JSON body, or undefined for 204. */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  let response = await signedInAttempt(path, options);
  let body = await readJson(response);

  // The action needs a fresh 2FA code: ask once, then repeat the call once.
  const prompt = handlers.mfaPrompt;
  if (
    options.session !== false &&
    prompt &&
    errorFrom(response.status, body).code === "mfa_required" &&
    response.status === 403
  ) {
    if (!(await prompt())) throw new ApiError(403, "mfa_cancelled", MESSAGES.mfaCancelled);
    response = await signedInAttempt(path, options);
    body = await readJson(response);
  }

  if (!response.ok) throw errorFrom(response.status, body);
  return body as T;
}
