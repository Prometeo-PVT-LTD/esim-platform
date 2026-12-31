import { describe, expect, it } from "vitest";
import { describeUnexpectedError } from "../src/core/unexpected-error.js";

const MARKER = "purple-walrus-picnic";
const FRAME = /\n\s+at .*unexpected-error\.test\.ts:\d+:\d+/;

class MadeUpError extends Error {}

describe("describeUnexpectedError", () => {
  it.each([
    ["one line", MARKER],
    ["several lines", `a\n    at ${MARKER} (/made/up.js:1:1)\n${MARKER}`],
    ["a fake frame at the end", `a\n    at ${MARKER} (/made/up.js:1:1)`],
    ["nothing", ""],
  ])("keeps the class and the frames when the message is %s", (_name, message) => {
    const text = describeUnexpectedError(new MadeUpError(message));
    expect(text).toMatch(/^MadeUpError\n/);
    expect(text).toMatch(FRAME);
    expect(text).not.toContain(MARKER);
  });

  it.each(["", "another message"])("drops the frames when the message became %j", (changed) => {
    const error = new MadeUpError(`a\n    at ${MARKER} (/made/up.js:1:1)`);
    // The stack is written when it is first read, and keeps that text.
    expect(error.stack).toContain(MARKER);
    error.message = changed;
    expect(describeUnexpectedError(error)).toBe("MadeUpError");
  });

  it("names a code before the class, and each cause, without their messages", () => {
    const cause = Object.assign(new TypeError(MARKER), { code: "ECONNREFUSED" });
    const text = describeUnexpectedError(new MadeUpError("made-up", { cause }));
    expect(text).toMatch(/^MadeUpError\n/);
    expect(text).toMatch(/\ncaused by ECONNREFUSED\n/);
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain("made-up");
  });

  it("stops when an error is its own cause", () => {
    const error = new MadeUpError("made-up");
    error.cause = error;
    expect(describeUnexpectedError(error).match(/caused by/g)).toHaveLength(5);
  });

  it.each([MARKER, { message: MARKER, stack: MARKER }, null, undefined])(
    "says only unknown for a thrown value that is not an Error",
    (value) => {
      expect(describeUnexpectedError(value)).toBe("unknown");
    },
  );
});
