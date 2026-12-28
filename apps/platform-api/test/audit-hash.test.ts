import { describe, expect, it } from "vitest";
import {
  type AuditRow,
  canonicalJson,
  computeAuditHash,
  serializeAuditRow,
} from "../src/modules/audit/audit-hash.js";
import { type JsonValue, redactDetails } from "../src/modules/audit/redact-details.js";

const ROW: AuditRow = {
  id: "019b4a3e-7c2a-7d1e-9f00-000000000001",
  platform_user_id: null,
  tenant_id: "019b4a3e-7c2a-7d1e-9f00-0000000000aa",
  action: "test.event",
  details: { step: "create_database", actor: "system", after: { b: [2, 1], a: null } },
  request_id: "req-1",
  created_at: new Date("2026-12-28T10:00:00.123Z"),
};

const SERIALIZED =
  '{"action":"test.event","created_at":"2026-12-28T10:00:00.123Z",' +
  '"details":{"actor":"system","after":{"a":null,"b":[2,1]},"step":"create_database"},' +
  '"id":"019b4a3e-7c2a-7d1e-9f00-000000000001","platform_user_id":null,' +
  '"request_id":"req-1","tenant_id":"019b4a3e-7c2a-7d1e-9f00-0000000000aa"}';

const PREV = "a".repeat(64);

describe("canonicalJson", () => {
  it("sorts keys at every level, also inside arrays, and keeps the order of arrays", () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }, 3], a: { f: true, e: "x" } })).toBe(
      '{"a":{"e":"x","f":true},"b":[{"c":2,"d":1},3]}',
    );
  });

  it.each([
    ["undefined", undefined],
    ["a date", new Date(0)],
    ["a bigint", 1n],
    ["NaN", NaN],
    ["a Map", new Map()],
  ])("refuses %s, at any level", (_case, value) => {
    expect(() => canonicalJson({ a: [value] } as unknown as JsonValue)).toThrow(TypeError);
  });
});

describe("serializeAuditRow", () => {
  it("writes every column, with nulls kept and the date in UTC milliseconds", () => {
    expect(serializeAuditRow(ROW)).toBe(SERIALIZED);
  });

  it("ignores fields that are not columns", () => {
    const extra = { ...ROW, hash: "x", body: "x" } as AuditRow;
    expect(serializeAuditRow(extra)).toBe(SERIALIZED);
  });
});

describe("computeAuditHash", () => {
  // Fixed values, made with a separate tool (shasum -a 256). If one changes, every
  // hash already stored would no longer match.
  it("is SHA-256 hex of the previous hash, a newline and the serialized row", () => {
    expect(computeAuditHash(null, ROW)).toBe(
      "2e999eaab535f0a7aaf7d7f6d7e387d355f08e8b7c9944afc4b336832507ad2b",
    );
    expect(computeAuditHash(PREV, ROW)).toBe(
      "073592208aaeccda65f29c30485b9faba08fb0601e3c4ed4a598f0a8424cd065",
    );
  });

  it("is the same when the keys come back in another order, as jsonb returns them", () => {
    const readBack = {
      ...ROW,
      details: { after: { a: null, b: [2, 1] }, actor: "system", step: "create_database" },
    };
    expect(computeAuditHash(PREV, readBack)).toBe(computeAuditHash(PREV, ROW));
  });

  it("is the same for redacted details after a JSON round trip", () => {
    const details = redactDetails({
      at: new Date(0),
      size: 5n,
      none: undefined,
      list: [{ token: "made-up", z: -0, a: 1e21 }],
    });
    const readBack = JSON.parse(JSON.stringify(details)) as typeof details;
    expect(computeAuditHash(PREV, { ...ROW, details: readBack })).toBe(
      computeAuditHash(PREV, { ...ROW, details }),
    );
  });

  const changes: [keyof AuditRow, unknown][] = [
    ["id", "019b4a3e-7c2a-7d1e-9f00-000000000002"],
    ["platform_user_id", "019b4a3e-7c2a-7d1e-9f00-0000000000bb"],
    ["tenant_id", null],
    ["action", "test.other"],
    ["details", null],
    ["details", { ...ROW.details, actor: "unknown" }],
    ["details", { ...ROW.details, after: { a: null, b: [1, 2] } }],
    ["request_id", null],
    ["request_id", ""],
    ["created_at", new Date("2026-12-28T10:00:00.124Z")],
  ];

  it.each(changes)("changes when %s becomes %j", (column, value) => {
    const changed = { ...ROW, [column]: value } as AuditRow;
    expect(computeAuditHash(PREV, changed)).not.toBe(computeAuditHash(PREV, ROW));
  });
});
