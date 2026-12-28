import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, DEFAULT_PORT, loadConfig } from "../src/core/config/config.js";
import { loadLocalEnvFile } from "../src/core/config/local-env.js";
import { loadSettings, StartupSettingsError } from "../src/core/startup.js";

const PRODUCTION = { APP_ENV: "production", ADMIN_ALLOWED_IPS: "203.0.113.10" };

function problemsFor(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe("loadConfig", () => {
  it("loads valid settings into a read-only object", () => {
    const config = loadConfig({ ...PRODUCTION, PORT: "5050" });
    expect(config).toEqual({
      APP_ENV: "production",
      PORT: 5050,
      ADMIN_ALLOWED_IPS: ["203.0.113.10"],
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.ADMIN_ALLOWED_IPS)).toBe(true);
  });

  it("ignores variables it does not know", () => {
    expect(Object.keys(loadConfig({ ...PRODUCTION, SOMETHING_ELSE: "x" })).sort()).toEqual([
      "ADMIN_ALLOWED_IPS",
      "APP_ENV",
      "PORT",
    ]);
  });

  describe("APP_ENV", () => {
    it("is production when unset or blank, so the safety checks apply", () => {
      expect(loadConfig({ ADMIN_ALLOWED_IPS: "203.0.113.10" }).APP_ENV).toBe("production");
      expect(loadConfig({ APP_ENV: " ", ADMIN_ALLOWED_IPS: "203.0.113.10" }).APP_ENV).toBe(
        "production",
      );
    });

    it("accepts development", () => {
      expect(loadConfig({ APP_ENV: "development" }).APP_ENV).toBe("development");
    });

    it("rejects any other value, and then still applies the production checks", () => {
      expect(problemsFor({ APP_ENV: "prod" })).toEqual([
        "APP_ENV: must be production or development",
        expect.stringMatching(/^ADMIN_ALLOWED_IPS: list at least one/),
      ]);
    });
  });

  describe("PORT", () => {
    it("defaults to 5000", () => {
      expect(DEFAULT_PORT).toBe(5000);
      expect(loadConfig(PRODUCTION).PORT).toBe(5000);
    });

    it.each(["0", "65536", "50.5", "-1", "1e3", "abc"])("rejects %s", (port) => {
      expect(problemsFor({ ...PRODUCTION, PORT: port })).toEqual([
        "PORT: must be a whole number from 1 to 65535",
      ]);
    });
  });

  describe("ADMIN_ALLOWED_IPS", () => {
    it("accepts IPv4 and IPv6 addresses and CIDR ranges, trimming spaces", () => {
      const config = loadConfig({
        ...PRODUCTION,
        ADMIN_ALLOWED_IPS: " 203.0.113.10 , 198.51.100.0/24,2001:db8::1,2001:db8::/32 ",
      });
      expect(config.ADMIN_ALLOWED_IPS).toEqual([
        "203.0.113.10",
        "198.51.100.0/24",
        "2001:db8::1",
        "2001:db8::/32",
      ]);
    });

    it.each(["office", "203.0.113.300", "203.0.113.0/33", "203.0.113.10,", "http://203.0.113.10"])(
      "rejects %j, naming the entry's position but not its value",
      (value) => {
        const problems = problemsFor({ ...PRODUCTION, ADMIN_ALLOWED_IPS: value });
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(
          /^ADMIN_ALLOWED_IPS: entry \d is not an IP address or CIDR range$/,
        );
      },
    );

    it("names every bad entry", () => {
      expect(
        problemsFor({ ...PRODUCTION, ADMIN_ALLOWED_IPS: "203.0.113.10,bad,198.51.100.0/24,x" }),
      ).toEqual([
        "ADMIN_ALLOWED_IPS: entry 2 is not an IP address or CIDR range",
        "ADMIN_ALLOWED_IPS: entry 4 is not an IP address or CIDR range",
      ]);
    });

    it("must not be empty in production", () => {
      for (const value of [undefined, "", "  "]) {
        expect(problemsFor({ APP_ENV: "production", ADMIN_ALLOWED_IPS: value })).toEqual([
          "ADMIN_ALLOWED_IPS: list at least one IP address or CIDR range (it may be empty only when APP_ENV is development)",
        ]);
      }
    });

    it("may be empty in development, which turns the check off", () => {
      expect(loadConfig({ APP_ENV: "development" }).ADMIN_ALLOWED_IPS).toEqual([]);
      expect(
        loadConfig({ APP_ENV: "development", ADMIN_ALLOWED_IPS: "" }).ADMIN_ALLOWED_IPS,
      ).toEqual([]);
    });
  });

  it("lists all problems in one startup message, without the bad values", () => {
    const badEntry = "made-up-bad-entry";
    try {
      loadSettings({ APP_ENV: "staging", PORT: "99999", ADMIN_ALLOWED_IPS: badEntry });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StartupSettingsError);
      const message = (error as Error).message;
      expect(message).toContain("APP_ENV: must be production or development");
      expect(message).toContain("PORT: must be a whole number from 1 to 65535");
      expect(message).toContain("ADMIN_ALLOWED_IPS: entry 1 is not an IP address");
      expect(message).not.toContain(badEntry);
      expect(message).not.toContain("staging");
      expect(message).not.toContain("99999");
    }
  });
});

describe("loadLocalEnvFile", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    vi.unstubAllEnvs();
  });

  function writeEnv(content: string): string {
    dir = mkdtempSync(join(tmpdir(), "platform-env-"));
    const file = join(dir, ".env");
    writeFileSync(file, content);
    return file;
  }

  it("loads values, keeps ones already set, and resolves relative *_FILE paths", () => {
    const file = writeEnv(
      "APP_ENV=development\nPORT=5001\nENCRYPTION_KEY_FILE=.secrets/encryption_key\nABS_FILE=/run/secrets/x\n",
    );
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("APP_ENV", undefined);
    vi.stubEnv("PORT", "5999");
    vi.stubEnv("ENCRYPTION_KEY_FILE", undefined);
    vi.stubEnv("ABS_FILE", undefined);

    loadLocalEnvFile(file);

    expect(process.env.APP_ENV).toBe("development");
    expect(process.env.PORT).toBe("5999");
    expect(process.env.ENCRYPTION_KEY_FILE).toBe(join(dir!, ".secrets/encryption_key"));
    expect(process.env.ABS_FILE).toBe("/run/secrets/x");
  });

  it("does nothing when NODE_ENV is production", () => {
    const file = writeEnv("APP_ENV=development\n");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ENV", undefined);

    loadLocalEnvFile(file);

    expect(process.env.APP_ENV).toBeUndefined();
  });

  it("does nothing when there is no .env file", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("APP_ENV", undefined);
    loadLocalEnvFile(join(tmpdir(), "no-such-folder-platform", ".env"));
    expect(process.env.APP_ENV).toBeUndefined();
  });
});
