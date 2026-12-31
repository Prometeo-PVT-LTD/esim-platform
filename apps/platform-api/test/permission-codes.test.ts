import { describe, expect, it } from "vitest";
import {
  PERMISSIONS,
  PLATFORM_ROLES,
  permissionCodesForRole,
} from "../src/modules/permissions/permission-codes.js";

const MFA_CODES = [
  "platform_user.create",
  "platform_user.role.change",
  "platform_account.password.change",
  "platform_account.2fa.update",
  "platform_account.passkey.add",
  "platform_account.passkey.remove",
  "tenant.create",
  "tenant.suspend",
  "tenant.resume",
  "tenant.delete",
  "plan.internal.assign",
  "invoice.mark_paid",
  "invoice.void",
  "provisioning.resume",
  "provisioning.cancel",
  "provisioning.migrate",
  "provisioning.export",
  "yesim_connection.create",
  "yesim_connection.token.rotate",
  "yesim_connection.cdr_access.update",
];

describe("platform permission codes", () => {
  const codes = PERMISSIONS.map((p) => p.code);

  it("has 50 codes and no duplicates", () => {
    expect(codes).toHaveLength(50);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("uses dotted lowercase codes", () => {
    for (const code of codes) {
      expect(code).toMatch(/^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_]*)+$/);
    }
  });

  it("marks exactly the 20 MFA codes", () => {
    const mfa = PERMISSIONS.filter((p) => p.requiresMfa).map((p) => p.code);
    expect(mfa.sort()).toEqual([...MFA_CODES].sort());
  });

  it("gives each role the expected number of codes", () => {
    expect(permissionCodesForRole("owner")).toHaveLength(50);
    expect(permissionCodesForRole("operator")).toHaveLength(28);
    expect(permissionCodesForRole("support")).toHaveLength(12);
    expect(permissionCodesForRole("billing")).toHaveLength(20);
  });

  it("gives owner every code", () => {
    expect(permissionCodesForRole("owner")).toEqual(codes);
  });

  it("lists only known roles, each at most once, with a description", () => {
    for (const p of PERMISSIONS) {
      expect(p.roles.length).toBeGreaterThan(0);
      expect(new Set(p.roles).size).toBe(p.roles.length);
      for (const role of p.roles) expect(PLATFORM_ROLES).toContain(role);
      expect(p.description.trim()).not.toBe("");
      expect(p.description).not.toMatch(/MFA/);
    }
  });
});
