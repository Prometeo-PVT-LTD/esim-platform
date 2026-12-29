import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_DENIED, MFA_REQUIRED } from "../../src/modules/permissions/access-errors.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { type AuthApp, startAuthApp, type TestStaff } from "./auth-app.js";
import { SampleRoutesModule } from "./sample-routes.js";

let t: AuthApp;
let ipCounter = 0;
const newIp = () => `198.51.100.${(ipCounter += 1)}`;
let requestCounter = 0;
const newRequestId = () => `authz-${(requestCounter += 1)}`;
const AGENT = "authorization-test-agent";

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
const staff = {} as Record<PlatformRole, TestStaff>;
const jars = {} as Record<PlatformRole, Jar>;

beforeAll(async () => {
  t = await startAuthApp({ imports: [SampleRoutesModule] });
  for (const role of ROLES) {
    staff[role] = await t.createStaff({ role });
    jars[role] = await t.signIn(staff[role], newIp());
  }
});

afterAll(async () => {
  await t?.close();
});

interface Call {
  readonly method: string;
  readonly path: string;
  /** The route pattern written to the audit row. */
  readonly route: string;
  readonly permission: string;
}

async function call(role: PlatformRole, target: Call) {
  const requestId = newRequestId();
  const ip = newIp();
  const reply = await t.request(target.method, target.path, {
    cookies: jars[role],
    requestId,
    ip,
    headers: { "user-agent": AGENT },
  });
  return { reply, requestId, ip };
}

async function auditRows(requestId: string) {
  const { rows } = await t.client.query<{
    action: string;
    platform_user_id: string | null;
    tenant_id: string | null;
    details: Record<string, unknown>;
  }>(
    "SELECT action, platform_user_id::text, tenant_id::text, details FROM platform_audit_event WHERE request_id = $1 ORDER BY created_at, id",
    [requestId],
  );
  return rows;
}

const FORBIDDEN_BODY = { error: { code: "forbidden", message: ACCESS_DENIED } };
const MFA_REQUIRED_BODY = { error: { code: "mfa_required", message: MFA_REQUIRED } };

type Outcome = "allowed" | "forbidden" | "mfa_required";

/** A sample of routes and what each role gets. MFA routes say mfa_required until a code is confirmed. */
const MATRIX: { call: Call; expected: Record<PlatformRole, Outcome> }[] = [
  {
    call: {
      method: "GET",
      path: "/sample/tenants",
      route: "/sample/tenants",
      permission: "tenant.view",
    },
    expected: { owner: "allowed", operator: "allowed", support: "allowed", billing: "allowed" },
  },
  {
    call: {
      method: "GET",
      path: "/sample/staff",
      route: "/sample/staff",
      permission: "platform_user.view",
    },
    expected: { owner: "allowed", operator: "allowed", support: "forbidden", billing: "forbidden" },
  },
  {
    call: {
      method: "PATCH",
      path: "/sample/plans/p-1",
      route: "/sample/plans/:id",
      permission: "plan.update",
    },
    expected: { owner: "allowed", operator: "forbidden", support: "forbidden", billing: "allowed" },
  },
  {
    call: {
      method: "GET",
      path: "/sample/break-glass",
      route: "/sample/break-glass",
      permission: "break_glass.view_all",
    },
    expected: {
      owner: "allowed",
      operator: "forbidden",
      support: "forbidden",
      billing: "forbidden",
    },
  },
  {
    call: {
      method: "POST",
      path: "/sample/tenants",
      route: "/sample/tenants",
      permission: "tenant.create",
    },
    expected: {
      owner: "mfa_required",
      operator: "mfa_required",
      support: "forbidden",
      billing: "forbidden",
    },
  },
  {
    call: {
      method: "POST",
      path: "/sample/invoices/inv-7/void",
      route: "/sample/invoices/:id/void",
      permission: "invoice.void",
    },
    expected: {
      owner: "mfa_required",
      operator: "forbidden",
      support: "forbidden",
      billing: "mfa_required",
    },
  },
  {
    call: {
      method: "DELETE",
      path: "/sample/tenants/t-9",
      route: "/sample/tenants/:id",
      permission: "tenant.delete",
    },
    expected: {
      owner: "mfa_required",
      operator: "forbidden",
      support: "forbidden",
      billing: "forbidden",
    },
  },
];

describe("each role on a sample of routes", () => {
  for (const { call: target, expected } of MATRIX) {
    for (const role of ROLES) {
      const outcome = expected[role];
      it(`${role} ${target.method} ${target.path}: ${outcome}`, async () => {
        const { reply, requestId, ip } = await call(role, target);
        const rows = await auditRows(requestId);

        if (outcome === "allowed") {
          expect(reply.status).toBe(200);
          expect(reply.body).toEqual({ ok: true, role });
          expect(rows).toEqual([]);
        } else if (outcome === "mfa_required") {
          expect(reply.status).toBe(403);
          expect(reply.body).toEqual(MFA_REQUIRED_BODY);
          expect(rows).toEqual([]);
        } else {
          expect(reply.status).toBe(403);
          expect(reply.body).toEqual(FORBIDDEN_BODY);
          expect(rows).toEqual([
            {
              action: "permission.denied",
              platform_user_id: staff[role].id,
              tenant_id: null,
              details: {
                actor: "staff",
                permission: target.permission,
                method: target.method,
                route: target.route,
                ip,
                userAgent: AGENT,
              },
            },
          ]);
        }
      });
    }
  }
});

describe("the denied row", () => {
  it("holds the route pattern, never the real path, query string or body", async () => {
    const requestId = newRequestId();
    const reply = await t.request("PATCH", "/sample/plans/private-plan-id?secret=made-up-value", {
      cookies: jars.support,
      requestId,
      body: { price: "made-up-body-value" },
    });
    expect(reply.status).toBe(403);
    const text = JSON.stringify(await auditRows(requestId));
    expect(text).toContain('"route":"/sample/plans/:id"');
    expect(text).not.toContain("private-plan-id");
    expect(text).not.toContain("made-up-value");
    expect(text).not.toContain("made-up-body-value");
  });
});

describe("not signed in", () => {
  it("gets 401 as before, on a permission route, with no audit row", async () => {
    const requestId = newRequestId();
    const reply = await t.request("GET", "/sample/tenants", { requestId });
    expect(reply.status).toBe(401);
    expect(reply.body).toEqual({ message: "Not signed in" });
    expect(await auditRows(requestId)).toEqual([]);
  });

  it("a made-up access cookie is not signed in either", async () => {
    const reply = await t.request("GET", "/sample/tenants", {
      cookies: { platform_access: "made-up-token" },
    });
    expect(reply.status).toBe(401);
  });
});

describe("@SignedIn() routes", () => {
  it("GET /auth/me works for every role", async () => {
    for (const role of ROLES) {
      const reply = await t.request("GET", "/auth/me", { cookies: jars[role] });
      expect(reply.status).toBe(200);
      expect(reply.body.role).toBe(role);
    }
  });
});

describe("permissions are read on every request", () => {
  it("a role change takes effect on the next request, with the same token", async () => {
    const person = await t.createStaff({ role: "support" });
    const jar = await t.signIn(person, newIp());
    const target = MATRIX[1]!.call; // platform_user.view: owner and operator only

    expect((await t.request(target.method, target.path, { cookies: jar })).status).toBe(403);
    await t.client.query(
      "UPDATE platform_user SET role_id = (SELECT id FROM platform_role WHERE code = 'operator') WHERE id = $1",
      [person.id],
    );
    const after = await t.request(target.method, target.path, { cookies: jar });
    expect(after.status).toBe(200);
    expect(after.body).toEqual({ ok: true, role: "operator" });
  });

  it("disabling the user ends their access on the next request (401)", async () => {
    const person = await t.createStaff({ role: "owner" });
    const jar = await t.signIn(person, newIp());
    expect((await t.request("GET", "/sample/tenants", { cookies: jar })).status).toBe(200);

    await t.client.query("UPDATE platform_user SET status = 'disabled' WHERE id = $1", [person.id]);
    const after = await t.request("GET", "/sample/tenants", { cookies: jar });
    expect(after.status).toBe(401);
    expect(after.body).toEqual({ message: "Not signed in" });
  });
});

describe("public routes", () => {
  it("GET /health needs nothing", async () => {
    const reply = await t.request("GET", "/health");
    expect(reply.status).toBe(200);
  });

  it("the setup routes answer without a session (404 for a made-up link)", async () => {
    const reply = await t.request("GET", "/auth/setup/made-up-link");
    expect(reply.status).toBe(404);
  });
});
