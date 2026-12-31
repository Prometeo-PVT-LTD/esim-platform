import { type NextRequest, NextResponse } from "next/server";

/** Set by the platform API at sign-in; HTTP-only, so only the server can see it. */
export const SESSION_COOKIE = "platform_refresh";

/**
 * Sends a browser with no session cookie straight to the sign-in page, before a signed-in
 * page loads. Only a first filter: the API checks every request, and an ended session is
 * caught by the fetch helper.
 */
export function proxy(request: NextRequest) {
  if (request.cookies.has(SESSION_COOKIE)) return NextResponse.next();
  return NextResponse.redirect(new URL("/sign-in", request.url));
}

export const config = {
  // Everything except the API proxy, Next's own files, and the sign-in and setup pages.
  matcher: ["/((?!api/|_next/|sign-in|setup|favicon\\.ico).*)"],
};
