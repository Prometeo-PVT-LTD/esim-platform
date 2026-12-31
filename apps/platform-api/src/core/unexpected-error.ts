import { errorCode } from "./error-code.js";

/** How many causes are followed. An error can even be its own cause. */
const MAX_CAUSES = 5;

/**
 * An unexpected error for the log: its code or class and its stack frames, then the same for
 * each cause. Never a message or other data, which can hold a password, a URL or a request.
 */
export function describeUnexpectedError(error: unknown): string {
  const lines = [errorCode(error), ...stackFrames(error)];
  let cause = causeOf(error);
  for (let i = 0; i < MAX_CAUSES && cause !== undefined; i += 1) {
    lines.push(`caused by ${errorCode(cause)}`, ...stackFrames(cause));
    cause = causeOf(cause);
  }
  return lines.join("\n");
}

function causeOf(error: unknown): unknown {
  return error instanceof Error ? (error.cause ?? undefined) : undefined;
}

/**
 * The "at …" lines. A stack starts with the class and the message, and the message can have
 * lines that look like frames, so the whole message is cut off first. When it is not there as
 * expected (it was changed after the error was made), there are no frames at all: we cannot
 * tell where the message ends.
 */
function stackFrames(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== "string") return [];
  const header = /^[\w.$]+(?: \[\w+\])?(?:: ?)?/.exec(error.stack)?.[0] ?? "";
  if (!error.stack.startsWith(error.message, header.length)) return [];
  const rest = error.stack.slice(header.length + error.message.length);
  if (!/^\n\s+at /.test(rest)) return [];
  return rest.split("\n").filter((line) => /^\s+at /.test(line));
}
