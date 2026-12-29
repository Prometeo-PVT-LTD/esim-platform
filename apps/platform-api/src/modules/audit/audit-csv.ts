import type { AuditEvent } from "./audit.repository.js";

export const AUDIT_CSV_COLUMNS = [
  "id",
  "created_at",
  "action",
  "actor",
  "platform_user_id",
  "tenant_id",
  "request_id",
  "details",
] as const;

/** A spreadsheet treats a cell starting with one of these as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * One CSV cell (RFC 4180): quoted when it holds a comma, quote or line break, with quotes
 * doubled. A cell that a spreadsheet would run as a formula gets a leading apostrophe, so
 * text written into an audit row can never become a formula on the reader's machine.
 */
export function csvCell(value: string | null): string {
  if (value === null) return "";
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function actorOf(details: unknown): string | null {
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const actor = (details as Record<string, unknown>).actor;
    return typeof actor === "string" ? actor : null;
  }
  return null;
}

/** The events as CSV text: a header row, then one line per event, lines ending in CRLF. */
export function auditCsv(events: readonly AuditEvent[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const event of events) {
    lines.push(
      [
        event.id,
        event.createdAt.toISOString(),
        event.action,
        actorOf(event.details),
        event.platformUserId,
        event.tenantId,
        event.requestId,
        JSON.stringify(event.details),
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\r\n")}\r\n`;
}
