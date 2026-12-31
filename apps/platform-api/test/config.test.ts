import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, DEFAULT_PORT, loadConfig } from "../src/core/config/config.js";
import { loadLocalEnvFile } from "../src/core/config/local-env.js";
import { loadSettings, StartupSettingsError } from "../src/core/startup.js";

const ORIGIN = "https://admin.example.com";
const PRODUCTION = {
  APP_ENV: "production",
  ADMIN_ALLOWED_IPS: "203.0.113.10",
  ADMIN_APP_ORIGIN: ORIGIN,
};
const DEVELOPMENT = { APP_ENV: "development", ADMIN_APP_ORIGIN: "http://localhost:3100" };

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
      ADMIN_APP_ORIGIN: ORIGIN,
      TRUSTED_PROXIES: [],
      TENANT_BASE_DOMAIN: null,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.ADMIN_ALLOWED_IPS)).toBe(true);
    expect(Object.isFrozen(config.TRUSTED_PROXIES)).toBe(true);
  });

  it("ignores variables it does not know", () => {
    expect(Object.keys(loadConfig({ ...PRODUCTION, SOMETHING_ELSE: "x" })).sort()).toEqual([
      "ADMIN_ALLOWED_IPS",
      "ADMIN_APP_ORIGIN",
      "APP_ENV",
      "PORT",
      "TENANT_BASE_DOMAIN",
      "TRUSTED_PROXIES",
    ]);
  });

  describe("APP_ENV", () => {
    it("is production when unset or blank, so the safety checks apply", () => {
      const withoutAppEnv: NodeJS.ProcessEnv = { ...PRODUCTION };
      delete withoutAppEnv.APP_ENV;
      expect(loadConfig(withoutAppEnv).APP_ENV).toBe("production");
      expect(loadConfig({ ...PRODUCTION, APP_ENV: " " }).APP_ENV).toBe("production");
    });

    it("accepts development", () => {
      expect(loadConfig(DEVELOPMENT).APP_ENV).toBe("development");
    });

    it("rejects any other value, and then still applies the production checks", () => {
      expect(problemsFor({ APP_ENV: "prod", ADMIN_APP_ORIGIN: ORIGIN })).toEqual([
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
        expect(problemsFor({ ...PRODUCTION, ADMIN_ALLOWED_IPS: value })).toEqual([
          "ADMIN_ALLOWED_IPS: list at least one IP address or CIDR range (it may be empty only when APP_ENV is development)",
        ]);
      }
    });

    it("may be empty in development, which turns the check off", () => {
      expect(loadConfig(DEVELOPMENT).ADMIN_ALLOWED_IPS).toEqual([]);
      expect(loadConfig({ ...DEVELOPMENT, ADMIN_ALLOWED_IPS: "" }).ADMIN_ALLOWED_IPS).toEqual([]);
    });
  });

  describe("ADMIN_APP_ORIGIN", () => {
    it("is required, with no default", () => {
      for (const value of [undefined, "", "  "]) {
        expect(problemsFor({ ...PRODUCTION, ADMIN_APP_ORIGIN: value })).toEqual([
          "ADMIN_APP_ORIGIN: set the admin app's address, e.g. https://admin.example.com",
        ]);
      }
    });

    it("accepts an https address, and http in development", () => {
      expect(
        loadConfig({ ...PRODUCTION, ADMIN_APP_ORIGIN: "https://admin.example.com:8443" }),
      ).toMatchObject({ ADMIN_APP_ORIGIN: "https://admin.example.com:8443" });
      expect(loadConfig(DEVELOPMENT).ADMIN_APP_ORIGIN).toBe("http://localhost:3100");
    });

    it.each([
      "admin.example.com",
      "https://admin.example.com/",
      "https://admin.example.com/setup",
      "https://admin.example.com?x=1",
      "ftp://admin.example.com",
      "https://user@admin.example.com",
      "HTTPS://ADMIN.EXAMPLE.COM",
    ])("rejects %j, without repeating it", (value) => {
      expect(problemsFor({ ...PRODUCTION, ADMIN_APP_ORIGIN: value })).toEqual([
        "ADMIN_APP_ORIGIN: must be an address like https://admin.example.com (no path or trailing slash)",
      ]);
    });

    it("must be https in production", () => {
      expect(problemsFor({ ...PRODUCTION, ADMIN_APP_ORIGIN: "http://admin.example.com" })).toEqual([
        "ADMIN_APP_ORIGIN: must start with https:// in production",
      ]);
    });
  });

  describe("TENANT_BASE_DOMAIN", () => {
    it.each(["localhost", "ourplatform.com"])("accepts %s", (domain) => {
      const config = loadConfig({ ...PRODUCTION, TENANT_BASE_DOMAIN: ` ${domain} ` });
      expect(config.TENANT_BASE_DOMAIN).toBe(domain);
    });

    it.each(["https://ourplatform.com", "ourplatform.com:80", "a b", "A.com", ".com", "a_b.com"])(
      "refuses %j without repeating it",
      (domain) => {
        try {
          loadConfig({ ...PRODUCTION, TENANT_BASE_DOMAIN: domain });
          expect.unreachable();
        } catch (error) {
          expect((error as Error).message).toContain("TENANT_BASE_DOMAIN: must be");
        }
      },
    );
  });

  describe("TRUSTED_PROXIES", () => {
    it("is empty by default: X-Forwarded-For is never trusted", () => {
      expect(loadConfig(PRODUCTION).TRUSTED_PROXIES).toEqual([]);
      expect(loadConfig({ ...PRODUCTION, TRUSTED_PROXIES: " " }).TRUSTED_PROXIES).toEqual([]);
    });

    it("accepts addresses and CIDR ranges", () => {
      expect(
        loadConfig({ ...PRODUCTION, TRUSTED_PROXIES: "10.89.50.10, 10.89.0.0/16,fd00::1" })
          .TRUSTED_PROXIES,
      ).toEqual(["10.89.50.10", "10.89.0.0/16", "fd00::1"]);
    });

    it("names each bad entry by position", () => {
      expect(problemsFor({ ...PRODUCTION, TRUSTED_PROXIES: "10.89.50.10,proxy" })).toEqual([
        "TRUSTED_PROXIES: entry 2 is not an IP address or CIDR range",
      ]);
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
