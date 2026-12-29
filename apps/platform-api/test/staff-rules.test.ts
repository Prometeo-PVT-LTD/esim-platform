import { describe, expect, it } from "vitest";
import { parseCreateOwnerArgs } from "../src/modules/auth/create-owner-command.js";
import {
  newStaffSchema,
  staffEmailSchema,
  staffNameSchema,
  usernameSchema,
} from "../src/modules/auth/staff-rules.js";

describe("username rule", () => {
  it.each(["ana", "Ana.Perera", "a_b-c.1", "7up", "x".repeat(50)])("accepts %s", (name) => {
    expect(usernameSchema.safeParse(name).success).toBe(true);
  });

  it.each([
    ["too short", "ab"],
    ["too long", "x".repeat(51)],
    ["a leading dot", ".ana"],
    ["a leading hyphen", "-ana"],
    ["a space", "ana perera"],
    ["an @", "ana@example"],
    ["a non-ASCII letter", "anä"],
    ["Cyrillic that looks like Latin", "аna"],
  ])("refuses %s", (_case, name) => {
    expect(usernameSchema.safeParse(name).success).toBe(false);
  });

  it("trims spaces around it", () => {
    expect(usernameSchema.parse("  ana  ")).toBe("ana");
  });
});

describe("name and email rules", () => {
  it("name: 1 to 200 characters after trimming", () => {
    expect(staffNameSchema.parse("  Ana Perera ")).toBe("Ana Perera");
    expect(staffNameSchema.safeParse("   ").success).toBe(false);
    expect(staffNameSchema.safeParse("x".repeat(200)).success).toBe(true);
    expect(staffNameSchema.safeParse("x".repeat(201)).success).toBe(false);
  });

  it("email: a normal address of at most 254 characters", () => {
    expect(staffEmailSchema.parse(" owner@example.com ")).toBe("owner@example.com");
    expect(staffEmailSchema.safeParse("not-an-email").success).toBe(false);
    expect(staffEmailSchema.safeParse(`${"a".repeat(64)}@${"b".repeat(185)}.com`).success).toBe(
      true,
    );
    expect(staffEmailSchema.safeParse(`${"a".repeat(64)}@${"b".repeat(186)}.com`).success).toBe(
      false,
    );
  });

  it("all three together", () => {
    expect(
      newStaffSchema.parse({ email: "owner@example.com", username: "owner", name: "The Owner" }),
    ).toEqual({ email: "owner@example.com", username: "owner", name: "The Owner" });
  });
});

describe("create-owner options", () => {
  const create = ["--email", "owner@example.com", "--username", "owner", "--name", "The Owner"];

  it("reads a create", () => {
    expect(parseCreateOwnerArgs(create)).toEqual({
      kind: "create",
      staff: { email: "owner@example.com", username: "owner", name: "The Owner" },
    });
    expect(
      parseCreateOwnerArgs(["--email=owner@example.com", "--username=owner", "--name=O"]),
    ).toMatchObject({ kind: "create" });
  });

  it("reads --renew-link alone", () => {
    expect(parseCreateOwnerArgs(["--renew-link"])).toEqual({ kind: "renew" });
    expect(parseCreateOwnerArgs(["--renew-link", "--email", "owner@example.com"])).toEqual({
      kind: "invalid",
      problems: ["--renew-link takes no other options."],
    });
  });

  it("lists every wrong or missing option, without echoing what was typed", () => {
    const result = parseCreateOwnerArgs(["--email", "typed-secret-looking-value", "--name", ""]);
    expect(result).toEqual({
      kind: "invalid",
      problems: [
        "--email is not a valid email address",
        "--username is missing",
        "--name must not be empty",
      ],
    });
    expect(JSON.stringify(result)).not.toContain("typed-secret-looking-value");
  });

  it("says which rule a given option breaks", () => {
    expect(
      parseCreateOwnerArgs(["--email", "o@example.com", "--username", "_abc", "--name", "O"]),
    ).toEqual({
      kind: "invalid",
      problems: [
        "--username may only use a-z, A-Z, 0-9, dot, underscore and hyphen, and must start with a letter or digit",
      ],
    });
  });

  it("refuses unknown options and extra words", () => {
    for (const argv of [[...create, "--role", "operator"], [...create, "extra"], ["--email"]]) {
      expect(parseCreateOwnerArgs(argv).kind).toBe("invalid");
    }
  });
});
