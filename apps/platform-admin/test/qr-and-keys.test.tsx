// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { passwordProblem, PASSWORD_MESSAGES } from "../components/setup/SetPassword.js";
import { QrCode } from "../components/ui/QrCode.js";
import { groupKey, keyOf } from "../lib/otpauth.js";
import { passwordLength } from "../lib/password.js";

describe("QR code", () => {
  it("draws the code as an SVG in the page, dark on white", () => {
    render(<QrCode value="otpauth://totp/x?secret=MADEUP" label="QR for test" />);
    const svg = screen.getByRole("img", { name: "QR for test" });
    expect(svg.tagName.toLowerCase()).toBe("svg");
    const path = svg.querySelector("path");
    expect(path?.getAttribute("d")).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(path?.getAttribute("fill")).toBe("var(--color-qr-dark)");
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("var(--color-qr-light)");
  });

  it("fits longer text in a bigger code", () => {
    const { container, rerender } = render(<QrCode value="short" label="a" />);
    const small = container.querySelector("svg")?.getAttribute("viewBox");
    rerender(<QrCode value={"x".repeat(200)} label="a" />);
    const big = container.querySelector("svg")?.getAttribute("viewBox");
    expect(Number(big?.split(" ")[2])).toBeGreaterThan(Number(small?.split(" ")[2]));
  });
});

describe("otpauth key", () => {
  it("reads the key from an otpauth address and groups it in fours", () => {
    expect(keyOf("otpauth://totp/A%3Ab?secret=ABCDEFGHIJ&issuer=A")).toBe("ABCDEFGHIJ");
    expect(groupKey("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
  });

  it("gives null for anything else", () => {
    expect(keyOf("https://example.com/?secret=X")).toBeNull();
    expect(keyOf("not a url")).toBeNull();
  });
});

describe("password rule", () => {
  it("counts characters as the API does (an emoji is one)", () => {
    expect(passwordLength("🔒🔒🔒")).toBe(3);
  });

  it("needs 12 to 128 characters and the same text twice", () => {
    expect(passwordProblem("x".repeat(11), "x".repeat(11))).toBe(PASSWORD_MESSAGES.tooShort);
    expect(passwordProblem("x".repeat(129), "x".repeat(129))).toBe(PASSWORD_MESSAGES.tooLong);
    expect(passwordProblem("x".repeat(12), "y".repeat(12))).toBe(PASSWORD_MESSAGES.mismatch);
    expect(passwordProblem("x".repeat(12), "x".repeat(12))).toBeNull();
  });
});
