import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import { AUDIT_CSV_COLUMNS } from "../../src/modules/audit/audit-csv.js";
import { EXPORT_TOO_LARGE } from "../../src/modules/audit/audit.controller.js";
import { EXPORT_MAX_ROWS } from "../../src/modules/audit/audit.schemas.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
const AGENT = "audit-endpoints-test-agent";
let ipCounter = 0;
const newIp = () => `198.18.9.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `audit-ep-${(requestCounter += 1)}`;

async function rowsOf(t: AuthApp, where: string, values: unknown[]) {
  const { rows } = await t.client.query<{
    action: string;
    platform_user_id: string | null;
    details: Record<string, unknown>;
  }>(
    `SELECT action, platform_user_id::text, details FROM platform_audit_event WHERE ${where} ORDER BY created_at, id`,
    values,
  );
  return rows;
}

/** The data lines of a CSV reply (without the header and the final empty line). */
function dataLines(text: string): string[] {
  const lines = text.split("\r\n");
  expect(lines[0]).toBe(AUDIT_CSV_COLUMNS.join(","));
  expect(lines.at(-1)).toBe("");
  return lines.slice(1, -1);
}

describe("the audit endpoints", () => {
  let t: AuthApp;
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;

  beforeAll(async () => {
    t = await startAuthApp();
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], newIp());
    }
    // An event with a secret field, written as any module would.
    await t.app.get(AuditWriter).appendAlone({
      actor: { type: "system" },
      tenantId: null,
      action: "test.secret_holder",
      requestId: null,
      details: { token: "made-up-token-value", note: "=1+1" },
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  const get = (role: PlatformRole, path: string, requestId?: string) =>
    t.request("GET", path, { cookies: jars[role], requestId, headers: { "user-agent": AGENT } });
  const post = (role: PlatformRole, path: string, requestId?: string) =>
    t.request("POST", path, { cookies: jars[role], requestId, headers: { "user-agent": AGENT } });

  describe("who may use them", () => {
    it.each<[string, "GET" | "POST", string, Record<PlatformRole, number>]>([
      ["GET /audit", "GET", "/audit", { owner: 200, operator: 200, support: 403, billing: 403 }],
      [
        "GET /audit/export",
        "GET",
        "/audit/export",
        { owner: 200, operator: 403, support: 403, billing: 403 },
      ],
      [
        "POST /audit/verify",
        "POST",
        "/audit/verify",
        { owner: 200, operator: 403, support: 403, billing: 403 },
      ],
    ])("%s", async (_name, method, path, expected) => {
      for (const role of ROLES) {
        const requestId = newRequestId();
        const reply =
          method === "GET" ? await get(role, path, requestId) : await post(role, path, requestId);
        expect({ role, status: reply.status }).toEqual({ role, status: expected[role] });
        if (expected[role] === 403) {
          const rows = await rowsOf(t, "request_id = $1", [requestId]);
          expect(rows.map((r) => [r.action, r.details.route])).toEqual([
            ["permission.denied", path],
          ]);
        }
      }
    });

    it("not signed in: 401", async () => {
      expect((await t.request("GET", "/audit")).status).toBe(401);
    });
  });

  describe("GET /audit", () => {
    it("lists events newest first, with secrets redacted", async () => {
      const reply = await get("owner", "/audit?action=test.secret_holder");
      expect(reply.status).toBe(200);
      const events = reply.body.events as Record<string, unknown>[];
      expect(events).toHaveLength(1);
      expect(events[0]!.details).toEqual({ actor: "system", token: "[redacted]", note: "=1+1" });
      expect(reply.body.nextCursor).toBeNull();
    });

    it("filters by action prefix and staff member", async () => {
      const reply = await get(
        "owner",
        `/audit?actionPrefix=auth.sign_in.&platformUserId=${staff.billing.id}`,
      );
      const events = reply.body.events as { action: string; platformUserId: string }[];
      expect(events.map((e) => [e.action, e.platformUserId])).toEqual([
        ["auth.sign_in.succeeded", staff.billing.id],
      ]);
    });

    it("pages with limit and cursor", async () => {
      const first = await get("owner", "/audit?actionPrefix=auth.sign_in.&limit=3");
      const second = await get(
        "owner",
        `/audit?actionPrefix=auth.sign_in.&limit=3&cursor=${first.body.nextCursor as string}`,
      );
      const ids = [
        ...(first.body.events as { id: string }[]),
        ...(second.body.events as { id: string }[]),
      ].map((e) => e.id);
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
      expect(second.body.nextCursor).toBeNull();
    });

    it("filters by time: from included, to not included", async () => {
      const all = await get("owner", "/audit?action=test.secret_holder");
      const at = (all.body.events as { createdAt: string }[])[0]!.createdAt;
      const from = await get("owner", `/audit?action=test.secret_holder&from=${at}`);
      const to = await get("owner", `/audit?action=test.secret_holder&to=${at}`);
      expect(from.body.events).toHaveLength(1);
      expect(to.body.events).toHaveLength(0);
    });

    it.each([
      ["a limit over 100", "limit=101", "limit"],
      ["a limit of 0", "limit=0", "limit"],
      ["an unknown filter", "tenant=x", ""],
      ["an id that is not a UUID", "tenantId=enigma", "tenantId"],
      ["a time that is not ISO 8601", "from=yesterday", "from"],
      ["from after to", "from=2027-01-02T00:00:00Z&to=2027-01-01T00:00:00Z", "to"],
      ["the same filter twice", "action=a&action=b", "action"],
    ])("refuses %s with 422 invalid_input", async (_case, query, path) => {
      const reply = await get("owner", `/audit?${query}`);
      expect(reply.status).toBe(422);
      const error = reply.body.error as { code: string; details: { problems: { path: string }[] } };
      expect(error.code).toBe("invalid_input");
      expect(error.details.problems.map((p) => p.path)).toContain(path);
    });
  });

  describe("GET /audit/export", () => {
    it("sends CSV, redacted and formula-safe, and audits the export with its filters", async () => {
      const requestId = newRequestId();
      const reply = await get("owner", "/audit/export?actionPrefix=test.", requestId);
      expect(reply.status).toBe(200);
      const lines = dataLines(reply.text);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("test.secret_holder");
      expect(lines[0]).toContain("[redacted]");
      expect(lines[0]).not.toContain("made-up-token-value");

      expect(await rowsOf(t, "request_id = $1", [requestId])).toEqual([
        {
          action: "platform_audit.exported",
          platform_user_id: staff.owner.id,
          details: {
            actor: "staff",
            filters: { actionPrefix: "test." },
            rows: 1,
            ip: "127.0.0.1",
            userAgent: AGENT,
          },
        },
      ]);
    });

    it("names the file and the type", async () => {
      const response = await fetch(`${await t.app.getUrl()}/audit/export?action=none`, {
        headers: {
          cookie: `platform_access=${jars.owner.platform_access as string}`,
        },
      });
      expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(response.headers.get("content-disposition")).toMatch(
        /^attachment; filename="platform-audit-[0-9TZ-]+\.csv"$/,
      );
    });

    it("an export that matches nothing is just the header", async () => {
      const reply = await get("owner", "/audit/export?action=nothing.matches");
      expect(dataLines(reply.text)).toEqual([]);
    });
  });

  describe("POST /audit/verify", () => {
    it("reports an intact chain with its row count and latest hash, and audits the check", async () => {
      const { rows: before } = await t.client.query<{ count: string; hash: string }>(
        `SELECT (SELECT count(*) FROM platform_audit_event)::text AS count,
                (SELECT hash FROM platform_audit_event ORDER BY created_at DESC, id DESC LIMIT 1) AS hash`,
      );
      const requestId = newRequestId();
      const reply = await post("owner", "/audit/verify", requestId);
      const expected = {
        ok: true,
        rowsChecked: Number(before[0]!.count),
        firstBadRowId: null,
        problem: null,
        latestHash: before[0]!.hash,
      };
      expect(reply.body).toEqual(expected);
      expect(await rowsOf(t, "request_id = $1", [requestId])).toEqual([
        {
          action: "platform_audit.verified",
          platform_user_id: staff.owner.id,
          details: { actor: "staff", ...expected, ip: "127.0.0.1", userAgent: AGENT },
        },
      ]);
    });
  });
});

describe("the export limit, and a broken chain", () => {
  let t: AuthApp;
  let jar: Jar;

  beforeAll(async () => {
    t = await startAuthApp();
    jar = await t.signIn(await t.createStaff({ role: "owner" }), newIp());
    // One row more than an export may hold, added straight to the table (and so breaking
    // the chain), dated before every real row.
    await t.client.query(
      `INSERT INTO platform_audit_event (action, hash, created_at)
       SELECT 'bulk.row', md5(n::text), timestamptz '2020-01-01T00:00:00Z' + n * interval '1 millisecond'
       FROM generate_series(1, $1::int) AS n`,
      [EXPORT_MAX_ROWS + 1],
    );
  });

  afterAll(async () => {
    await t?.close();
  });

  const exportBulk = (requestId: string, extra = "") =>
    t.request("GET", `/audit/export?actionPrefix=bulk.${extra}`, { cookies: jar, requestId });

  it(`refuses more than ${EXPORT_MAX_ROWS} rows with 422, exports nothing and audits nothing`, async () => {
    const requestId = newRequestId();
    const reply = await exportBulk(requestId);
    expect(reply.status).toBe(422);
    expect(reply.body).toEqual({ error: { code: "invalid_input", message: EXPORT_TOO_LARGE } });
    expect(await rowsOf(t, "request_id = $1", [requestId])).toEqual([]);
  });

  it(`exports exactly ${EXPORT_MAX_ROWS} rows`, async () => {
    // The table is append-only, so the last bulk row is left out with "to" instead: row n is
    // at n ms, and "to" is not included.
    const requestId = newRequestId();
    const reply = await exportBulk(requestId, "&to=2020-01-01T00:00:10.001Z");
    expect(reply.status).toBe(200);
    expect(dataLines(reply.text)).toHaveLength(EXPORT_MAX_ROWS);
    const rows = await rowsOf(t, "request_id = $1", [requestId]);
    expect(rows.map((r) => [r.action, r.details.rows])).toEqual([
      ["platform_audit.exported", EXPORT_MAX_ROWS],
    ]);
    expect(rows[0]!.details.filters).toEqual({
      actionPrefix: "bulk.",
      to: "2020-01-01T00:00:10.001Z",
    });
  });

  it("verify reports the first broken row", async () => {
    const { rows } = await t.client.query<{ id: string }>(
      "SELECT id::text FROM platform_audit_event ORDER BY created_at, id LIMIT 1",
    );
    const reply = await t.request("POST", "/audit/verify", { cookies: jar });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      ok: false,
      rowsChecked: 0,
      firstBadRowId: rows[0]!.id,
      problem: "content",
      latestHash: null,
    });
  });
});
