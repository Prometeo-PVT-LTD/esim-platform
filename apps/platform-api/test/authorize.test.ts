import { describe, expect, it } from "vitest";
import {
  authorize,
  MFA_FRESH_MINUTES,
  mfaVerifiedUntil,
  requiresMfa,
} from "../src/modules/permissions/authorize.js";
import {
  PERMISSIONS,
  PLATFORM_ROLES,
  type PermissionCode,
  type PlatformRole,
  permissionCodesForRole,
} from "../src/modules/permissions/permission-codes.js";

const held = (role: PlatformRole) => new Set<string>(permissionCodesForRole(role));
const NOW = new Date("2026-12-29T10:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

describe("permissions of each role", () => {
  it("owner holds all 50", () => {
    expect(held("owner").size).toBe(50);
    for (const p of PERMISSIONS) expect(authorize(held("owner"), p.code, NOW, NOW)).toBe("allowed");
  });

  it("support has no tenant.create", () => {
    expect(authorize(held("support"), "tenant.create", NOW, NOW)).toBe("forbidden");
  });

  it("billing has invoice.void", () => {
    expect(authorize(held("billing"), "invoice.void", NOW, NOW)).toBe("allowed");
  });

  it("only owner has tenant.delete", () => {
    const holders = PLATFORM_ROLES.filter((role) => held(role).has("tenant.delete"));
    expect(holders).toEqual(["owner"]);
  });

  it("only owner has the audit export and verify; operator can view the log", () => {
    for (const code of ["platform_audit.export", "platform_audit.verify"] as const) {
      expect(PLATFORM_ROLES.filter((role) => held(role).has(code))).toEqual(["owner"]);
    }
    expect(PLATFORM_ROLES.filter((role) => held(role).has("platform_audit.view"))).toEqual([
      "owner",
      "operator",
    ]);
  });
});

describe("authorize", () => {
  const ALL = new Set<string>(PERMISSIONS.map((p) => p.code));

  it("a permission not held is forbidden, even with a fresh 2FA code", () => {
    expect(authorize(new Set(), "tenant.view", NOW, NOW)).toBe("forbidden");
    expect(authorize(new Set(["tenant.view"]), "tenant.delete", NOW, NOW)).toBe("forbidden");
  });

  it("a held permission without MFA is allowed with no 2FA code at all", () => {
    expect(authorize(ALL, "tenant.view", null, NOW)).toBe("allowed");
  });

  it("20 permissions need MFA", () => {
    expect(PERMISSIONS.filter((p) => requiresMfa(p.code))).toHaveLength(20);
  });

  describe("a permission marked MFA", () => {
    const code: PermissionCode = "tenant.delete";

    it("needs a confirmed 2FA code", () => {
      expect(authorize(ALL, code, null, NOW)).toBe("mfa_required");
    });

    it(`is allowed up to ${MFA_FRESH_MINUTES} minutes after the code`, () => {
      expect(authorize(ALL, code, NOW, NOW)).toBe("allowed");
      expect(authorize(ALL, code, minutesAgo(MFA_FRESH_MINUTES), NOW)).toBe("allowed");
    });

    it("asks again 1 ms after the 5 minutes", () => {
      const justTooOld = new Date(minutesAgo(MFA_FRESH_MINUTES).getTime() - 1);
      expect(authorize(ALL, code, justTooOld, NOW)).toBe("mfa_required");
    });

    it("does not trust a confirmation time in the future", () => {
      expect(authorize(ALL, code, new Date(NOW.getTime() + 1000), NOW)).toBe("mfa_required");
    });
  });
});

describe("mfaVerifiedUntil", () => {
  it("is null when no code was confirmed", () => {
    expect(mfaVerifiedUntil(null, NOW)).toBeNull();
  });

  it("is 5 minutes after the confirmation while that is not past", () => {
    expect(mfaVerifiedUntil(minutesAgo(2), NOW)).toEqual(minutesAgo(-3));
    expect(mfaVerifiedUntil(minutesAgo(5), NOW)).toEqual(NOW);
  });

  it("is null once the 5 minutes are past, or for a time in the future", () => {
    expect(mfaVerifiedUntil(new Date(minutesAgo(5).getTime() - 1), NOW)).toBeNull();
    expect(mfaVerifiedUntil(new Date(NOW.getTime() + 1), NOW)).toBeNull();
  });
});
