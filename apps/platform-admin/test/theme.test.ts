// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentTheme, setTheme, THEME_BOOT_SCRIPT, THEME_STORAGE_KEY } from "../lib/theme.js";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("theme", () => {
  it("is dark by default and remembers light", () => {
    expect(currentTheme()).toBe("dark");
    setTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    setTheme("dark");
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("still switches when storage is blocked", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => setTheme("light")).not.toThrow();
    expect(currentTheme()).toBe("light");
  });

  it("the boot script applies a remembered choice and survives blocked storage", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    new Function(THEME_BOOT_SCRIPT)();
    expect(document.documentElement.dataset.theme).toBe("light");

    delete document.documentElement.dataset.theme;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => new Function(THEME_BOOT_SCRIPT)()).not.toThrow();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });
});
