import { describe, expect, it } from "vitest";
import { describeUnexpectedError } from "../src/core/unexpected-error.js";

const SECRET = "Zq7xW9kLm2VtR4";
const FRAME = /\n\s+at .*unexpected-error\.test\.ts:\d+:\d+/;

class MadeUpError extends Error {}

describe("describeUnexpectedError", () => {
  it.each([
    ["one line", SECRET],
    ["several lines", `a\n    at ${SECRET} (/made/up.js:1:1)\n${SECRET}`],
    ["a fake frame at the end", `a\n    at ${SECRET} (/made/up.js:1:1)`],
    ["nothing", ""],
  ])("keeps the class and the frames when the message is %s", (_name, message) => {
    const text = describeUnexpectedError(new MadeUpError(message));
    expect(text).toMatch(/^MadeUpError\n/);
    expect(text).toMatch(FRAME);
    expect(text).not.toContain(SECRET);
  });

  it.each(["", "another message"])("drops the frames when the message became %j", (changed) => {
    const error = new MadeUpError(`a\n    at ${SECRET} (/made/up.js:1:1)`);
    // The stack is written when it is first read, and keeps that text.
    expect(error.stack).toContain(SECRET);
    error.message = changed;
    expect(describeUnexpectedError(error)).toBe("MadeUpError");
  });

  it("names a code before the class, and each cause, without their messages", () => {
    const cause = Object.assign(new TypeError(SECRET), { code: "ECONNREFUSED" });
    const text = describeUnexpectedError(new MadeUpError("made-up", { cause }));
    expect(text).toMatch(/^MadeUpError\n/);
    expect(text).toMatch(/\ncaused by ECONNREFUSED\n/);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("made-up");
  });

  it("stops when an error is its own cause", () => {
    const error = new MadeUpError("made-up");
    error.cause = error;
    expect(describeUnexpectedError(error).match(/caused by/g)).toHaveLength(5);
  });

  it.each([SECRET, { message: SECRET, stack: SECRET }, null, undefined])(
    "says only unknown for a thrown value that is not an Error",
    (value) => {
      expect(describeUnexpectedError(value)).toBe("unknown");
    },
  );
});
