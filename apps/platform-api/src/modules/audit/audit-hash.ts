import { createHash } from "node:crypto";
import { isPlainObject, type JsonObject, type JsonValue } from "./redact-details.js";

/** One platform_audit_event row, as it is hashed. Keys are the database column names. */
export interface AuditRow {
  readonly id: string;
  readonly platform_user_id: string | null;
  readonly tenant_id: string | null;
  readonly action: string;
  /** The stored value: the result of redactDetails, or what was read from the database. */
  readonly details: JsonObject | null;
  readonly request_id: string | null;
  /** Whole milliseconds: the app sets the time and stores this same value. */
  readonly created_at: Date;
}

/**
 * JSON with the keys sorted at every level. jsonb does not keep the order of keys, so
 * this gives the same text for a row when it is written and when it is read back.
 * Refuses anything that is not plain JSON, because it would not be stored as it is.
 */
export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const object = value as JsonObject;
    const fields = Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] as JsonValue)}`);
    return `{${fields.join(",")}}`;
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    Number.isFinite(value)
  ) {
    return JSON.stringify(value);
  }
  throw new TypeError("audit: only plain JSON can be hashed");
}

/**
 * The row as JSON with sorted keys. The date is ISO 8601 in UTC with milliseconds, e.g.
 * "2026-12-28T10:00:00.000Z". An empty column is null, never left out. Changing this
 * format changes every hash.
 */
export function serializeAuditRow(row: AuditRow): string {
  return canonicalJson({
    id: row.id,
    platform_user_id: row.platform_user_id,
    tenant_id: row.tenant_id,
    action: row.action,
    details: row.details,
    request_id: row.request_id,
    created_at: row.created_at.toISOString(),
  });
}

/**
 * The row's hash: SHA-256, as lowercase hex, of the previous row's hash (an empty string
 * for the first row), a newline, and the serialized row. Any change to a row, or to the
 * order of rows, breaks the chain from that point.
 */
export function computeAuditHash(prevHash: string | null, row: AuditRow): string {
  return createHash("sha256")
    .update(`${prevHash ?? ""}\n${serializeAuditRow(row)}`)
    .digest("hex");
}
