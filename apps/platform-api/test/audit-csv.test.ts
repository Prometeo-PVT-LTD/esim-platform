import { describe, expect, it } from "vitest";
import { AUDIT_CSV_COLUMNS, auditCsv, csvCell } from "../src/modules/audit/audit-csv.js";
import type { AuditEvent } from "../src/modules/audit/audit.repository.js";

describe("csvCell", () => {
  it("leaves plain text as it is, and null empty", () => {
    expect(csvCell("tenant.create")).toBe("tenant.create");
    expect(csvCell(null)).toBe("");
  });

  it("quotes commas, quotes and line breaks, doubling the quotes", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
  });

  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"])(
    "keeps %j from running as a spreadsheet formula",
    (value) => {
      expect(csvCell(value).replace(/^"/, "").startsWith("'")).toBe(true);
    },
  );

  it("a formula with a comma is guarded and quoted", () => {
    expect(csvCell('=HYPERLINK("x",1)')).toBe('"\'=HYPERLINK(""x"",1)"');
  });
});

describe("auditCsv", () => {
  const event = (overrides: Partial<AuditEvent>): AuditEvent => ({
    id: "01a2c135-a9f8-7349-982f-90d3116635cc",
    platformUserId: null,
    tenantId: null,
    action: "auth.ip_denied",
    details: { actor: "unknown", ip: "192.0.2.1" },
    requestId: null,
    createdAt: new Date("2027-01-04T09:00:00.000Z"),
    ...overrides,
  });

  it("writes the header and one CRLF line per event", () => {
    const csv = auditCsv([
      event({}),
      event({
        action: "platform_audit.exported",
        platformUserId: "01a2c14e-7d33-7cce-9505-b3c03899640b",
        requestId: "req-1",
        details: { actor: "staff", filters: { action: "a,b" } },
      }),
    ]);
    expect(csv.split("\r\n")).toEqual([
      AUDIT_CSV_COLUMNS.join(","),
      '01a2c135-a9f8-7349-982f-90d3116635cc,2027-01-04T09:00:00.000Z,auth.ip_denied,unknown,,,,"{""actor"":""unknown"",""ip"":""192.0.2.1""}"',
      '01a2c135-a9f8-7349-982f-90d3116635cc,2027-01-04T09:00:00.000Z,platform_audit.exported,staff,01a2c14e-7d33-7cce-9505-b3c03899640b,,req-1,"{""actor"":""staff"",""filters"":{""action"":""a,b""}}"',
      "",
    ]);
  });

  it("only the header when there are no events", () => {
    expect(auditCsv([])).toBe(`${AUDIT_CSV_COLUMNS.join(",")}\r\n`);
  });

  it("a line break inside details stays inside its cell (JSON escapes it)", () => {
    const csv = auditCsv([event({ details: { actor: "system", note: "two\nlines" } })]);
    expect(csv.split("\r\n")).toHaveLength(3);
  });
});
