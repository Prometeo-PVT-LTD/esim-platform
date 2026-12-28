import { describe, expect, it } from "vitest";
import {
  type AuditDetails,
  AuditDetailsError,
  redactDetails,
} from "../src/modules/audit/redact-details.js";

/** Passes a value the types do not allow, to test the check at run time. */
const redactAny = (details: unknown) => redactDetails(details as AuditDetails);

describe("redaction", () => {
  it.each([
    "password",
    "secret",
    "token",
    "key",
    "totp",
    "pin",
    "puk",
    "authorization",
    "newPassword",
    "Authorization",
    "API_KEY",
    "step_key",
    "token_secret_ref",
  ])("redacts %s", (name) => {
    expect(redactDetails({ [name]: "made-up" })).toEqual({ [name]: "[redacted]" });
  });

  it("redacts at every level, inside objects and arrays", () => {
    const result = redactDetails({
      name: "Enigma",
      before: { token: "made-up-1", plan: { code: "PRO", apiKey: "made-up-2" } },
      items: [{ pin: "made-up-3", id: 1 }, [{ puk: "made-up-4" }], "text"],
    });
    expect(result).toEqual({
      name: "Enigma",
      before: { token: "[redacted]", plan: { code: "PRO", apiKey: "[redacted]" } },
      items: [{ pin: "[redacted]", id: 1 }, [{ puk: "[redacted]" }], "text"],
    });
    expect(JSON.stringify(result)).not.toContain("made-up");
  });

  it("redacts the whole value, whatever its type", () => {
    const result = redactDetails({
      secret: { value: "made-up" },
      tokens: ["made-up", "made-up"],
      totp: 123456,
      password: null,
      key: new Map([["a", "made-up"]]) as unknown as string,
    });
    expect(new Set(Object.values(result))).toEqual(new Set(["[redacted]"]));
  });

  it("keeps actor, jobId and step", () => {
    const details = { actor: "system", jobId: "job-1", step: "create_database" };
    expect(redactDetails(details)).toEqual(details);
  });

  it("does not change the caller's object", () => {
    const details = { before: { token: "made-up" } };
    redactDetails(details);
    expect(details).toEqual({ before: { token: "made-up" } });
  });
});

describe("conversion to plain JSON", () => {
  it("converts dates, bigints, undefined and -0", () => {
    const sparse: string[] = [];
    sparse[1] = "b";
    const result = redactDetails({
      at: new Date("2026-12-28T10:00:00.123Z"),
      bytes: 9007199254740993n,
      missing: undefined,
      zero: -0,
      list: [undefined, 1n, new Date(0)],
      sparse,
    });
    expect(result).toStrictEqual({
      at: "2026-12-28T10:00:00.123Z",
      bytes: "9007199254740993",
      missing: null,
      zero: 0,
      list: [null, "1", "1970-01-01T00:00:00.000Z"],
      sparse: [null, "b"],
    });
  });

  it("leaves nothing that JSON would change", () => {
    const result = redactDetails({
      a: undefined,
      b: [new Date(0), -0, 1e21, 0.1],
      c: { d: 5n, "10": true, "9": "é😀" },
    });
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
  });

  it("keeps a field named __proto__", () => {
    const result = redactAny(JSON.parse('{"__proto__": {"a": 1}}'));
    expect(JSON.stringify(result)).toBe('{"__proto__":{"a":1}}');
  });

  it("allows the same object twice when it is not inside itself", () => {
    const limits = { max: 5 };
    expect(redactDetails({ before: limits, after: limits })).toEqual({
      before: { max: 5 },
      after: { max: 5 },
    });
  });

  const circular: Record<string, unknown> = {};
  circular.self = [circular];

  it.each([
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["an invalid date", new Date("wrong")],
    ["a function", () => 1],
    ["a symbol", Symbol("s")],
    ["a Map", new Map()],
    ["a Buffer", Buffer.from("x")],
    ["a class instance", new (class Money {})()],
    ["an object inside itself", circular],
    ["a symbol as field name", { [Symbol("s")]: 1 }],
    ["a NUL character", "a\u0000b"],
    ["half a surrogate pair", "a\ud800"],
    ["a NUL character in a field name", { "a\u0000": 1 }],
  ])("refuses %s", (_case, value) => {
    expect(() => redactAny({ nested: [value] })).toThrow(AuditDetailsError);
  });

  it.each([
    ["null", null],
    ["an array", []],
    ["text", "x"],
    ["a date", new Date(0)],
  ])("refuses %s as the details themselves", (_case, value) => {
    expect(() => redactAny(value)).toThrow(AuditDetailsError);
  });

  it("names the field in the error, never the value", () => {
    expect(() => redactAny({ before: [{ note: "made-up\u0000" }] })).toThrow(
      /^Audit details\.before\[0\]\.note: contains a character the database cannot store$/,
    );
  });
});
