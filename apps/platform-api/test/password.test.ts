import { describe, expect, it } from "vitest";
import {
  ARGON2_SETTINGS,
  hashPassword,
  passwordRuleProblem,
  verifyPassword,
} from "../src/modules/auth/password.js";

const MADE_UP = "made-up-password-123";

describe("password hashing", () => {
  it("uses argon2id with the settings in ARGON2_SETTINGS", async () => {
    expect(ARGON2_SETTINGS).toEqual({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    const hash = await hashPassword(MADE_UP);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(hash).not.toContain(MADE_UP);
  });

  it("verifies the right password and refuses a wrong one", async () => {
    const hash = await hashPassword(MADE_UP);
    expect(await verifyPassword(hash, MADE_UP)).toBe(true);
    expect(await verifyPassword(hash, `${MADE_UP}x`)).toBe(false);
  });

  it("gives a different hash each time (random salt)", async () => {
    expect(await hashPassword(MADE_UP)).not.toBe(await hashPassword(MADE_UP));
  });

  it("with no stored hash, still runs a full check and always refuses", async () => {
    const real = await hashPassword(MADE_UP);
    await verifyPassword(null, MADE_UP); // the dummy hash is made on first use

    const time = async (fn: () => Promise<unknown>) => {
      const start = performance.now();
      await fn();
      return performance.now() - start;
    };
    const withHash = await time(() => verifyPassword(real, "wrong-made-up-password"));
    const withoutHash = await time(() => verifyPassword(null, MADE_UP));
    expect(await verifyPassword(null, MADE_UP)).toBe(false);
    // Same argon2 work either way: far closer than the cost of one check.
    expect(withoutHash).toBeGreaterThan(withHash / 3);
  });

  it("refuses a broken stored hash instead of throwing", async () => {
    expect(await verifyPassword("not-a-hash", MADE_UP)).toBe(false);
  });
});

describe("passwordRuleProblem", () => {
  it("accepts 12 to 128 characters", () => {
    expect(passwordRuleProblem("a".repeat(12))).toBeNull();
    expect(passwordRuleProblem("a".repeat(128))).toBeNull();
  });

  it("refuses shorter and longer passwords", () => {
    expect(passwordRuleProblem("a".repeat(11))).toBe("The password must be at least 12 characters");
    expect(passwordRuleProblem("a".repeat(129))).toBe(
      "The password must be at most 128 characters",
    );
  });

  it("counts characters as people do", () => {
    expect(passwordRuleProblem("🔑".repeat(12))).toBeNull();
    expect(passwordRuleProblem("🔑".repeat(11))).not.toBeNull();
  });
});
