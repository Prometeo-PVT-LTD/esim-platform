import type { IncomingMessage, ServerResponse } from "node:http";

/** The access token (15 minutes). */
export const ACCESS_COOKIE = "platform_access";
/** The refresh token (until the session's 12 hours are up). */
export const REFRESH_COOKIE = "platform_refresh";

export interface CookieOptions {
  /** False only in development (plain http on this machine). */
  readonly secure: boolean;
}

function cookie(
  name: string,
  value: string,
  maxAgeSeconds: number,
  options: CookieOptions,
): string {
  // HttpOnly: page JavaScript never sees it. SameSite=Strict: never sent from another site.
  const parts = [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

/** Sets both token cookies. */
export function setAuthCookies(
  res: ServerResponse,
  tokens: {
    accessToken: string;
    accessMaxAge: number;
    refreshToken: string;
    refreshMaxAge: number;
  },
  options: CookieOptions,
): void {
  res.setHeader("Set-Cookie", [
    cookie(ACCESS_COOKIE, tokens.accessToken, tokens.accessMaxAge, options),
    cookie(REFRESH_COOKIE, tokens.refreshToken, tokens.refreshMaxAge, options),
  ]);
}

/** Tells the browser to delete both token cookies. */
export function clearAuthCookies(res: ServerResponse, options: CookieOptions): void {
  res.setHeader("Set-Cookie", [
    cookie(ACCESS_COOKIE, "", 0, options),
    cookie(REFRESH_COOKIE, "", 0, options),
  ]);
}

/** One cookie's value from the request, or null. Our tokens never need decoding. */
export function readCookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}
