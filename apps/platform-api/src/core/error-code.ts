/**
 * A short code such as ECONNREFUSED or P2010, or the error's class name. Safe to log and
 * store. An unknown error's message is not: it can hold a database address or a secret.
 */
export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.constructor.name : "unknown";
}
