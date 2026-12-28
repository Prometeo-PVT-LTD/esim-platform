import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileSecretStore } from "../src/core/secrets/file-secret-store.js";
import {
  PLATFORM_SECRET_FILES,
  type PlatformSecretFileName,
  SecretsError,
} from "../src/core/secrets/secret-store.js";
import { loadSettings, StartupSettingsError } from "../src/core/startup.js";
import { newEd25519Pem, TempSecretFolder, TEST_VALUES, testSecretValues } from "./test-settings.js";

let folder: TempSecretFolder;

beforeEach(() => {
  folder = new TempSecretFolder();
});

afterEach(() => {
  folder.remove();
});

function problemsOf(load: () => unknown): readonly string[] {
  try {
    load();
  } catch (error) {
    if (error instanceof SecretsError) return error.problems;
    throw error;
  }
  return [];
}

/** Loads with every secret valid except the ones given here. */
function problemsWith(overrides: Partial<Record<PlatformSecretFileName, string>>) {
  const env = folder.writeAll({ ...testSecretValues(), ...overrides });
  return problemsOf(() => FileSecretStore.load(env));
}

describe("reading the files", () => {
  it("reads each secret and trims one trailing newline", async () => {
    const values = testSecretValues();
    const store = FileSecretStore.load(folder.writeAll(values));
    expect(await store.get("DATABASE_URL")).toBe(values.DATABASE_URL_FILE);
    expect(await store.get("STAFF_JWT_SIGNING_KEY")).toBe(values.STAFF_JWT_SIGNING_KEY_FILE);
    expect(await store.get("SUPPORT_TOKEN_SIGNING_KEY")).toBe(
      values.SUPPORT_TOKEN_SIGNING_KEY_FILE,
    );
    expect(await store.get("ENCRYPTION_KEY")).toBe(values.ENCRYPTION_KEY_FILE);
  });

  it("trims only one newline, also a Windows one", async () => {
    const env = folder.writeAll();
    env.DATABASE_URL_FILE = folder.write("url_crlf", "made-up-url\r\n");
    expect(await FileSecretStore.load(env).get("DATABASE_URL")).toBe("made-up-url");
    env.DATABASE_URL_FILE = folder.write("url_two", "made-up-url\n\n");
    expect(await FileSecretStore.load(env).get("DATABASE_URL")).toBe("made-up-url\n");
  });

  it("reports every unset variable by name", () => {
    expect(problemsOf(() => FileSecretStore.load({}))).toEqual(
      PLATFORM_SECRET_FILES.map((variable) => `${variable}: missing`),
    );
  });

  it("treats a blank variable as unset", () => {
    const env = { ...folder.writeAll(), ENCRYPTION_KEY_FILE: "  " };
    expect(problemsOf(() => FileSecretStore.load(env))).toEqual(["ENCRYPTION_KEY_FILE: missing"]);
  });

  it("reports a missing file with its variable and path", () => {
    const env = { ...folder.writeAll(), DATABASE_URL_FILE: `${folder.dir}/no-such-file` };
    expect(problemsOf(() => FileSecretStore.load(env))).toEqual([
      `DATABASE_URL_FILE: file not found (${folder.dir}/no-such-file)`,
    ]);
  });

  it("reports a file that cannot be read", () => {
    const env = folder.writeAll();
    chmodSync(env.DATABASE_URL_FILE, 0o000);
    const problems = problemsOf(() => FileSecretStore.load(env));
    chmodSync(env.DATABASE_URL_FILE, 0o600);
    // Running as root can read any file; then there is nothing to report.
    if (problems.length > 0) {
      expect(problems).toEqual([
        `DATABASE_URL_FILE: file cannot be read (${env.DATABASE_URL_FILE})`,
      ]);
    }
  });

  it.each(["", "\n", "   \n"])("reports an empty file (%j)", (content) => {
    const env = folder.writeAll();
    env.STAFF_JWT_SIGNING_KEY_FILE = folder.write("empty", content);
    expect(problemsOf(() => FileSecretStore.load(env))).toEqual([
      `STAFF_JWT_SIGNING_KEY_FILE: file is empty (${env.STAFF_JWT_SIGNING_KEY_FILE})`,
    ]);
  });

  it("reports all problems together", () => {
    const env = folder.writeAll();
    delete (env as Partial<typeof env>).ENCRYPTION_KEY_FILE;
    env.DATABASE_URL_FILE = folder.write("empty", "");
    expect(problemsOf(() => FileSecretStore.load(env))).toEqual([
      expect.stringMatching(/^DATABASE_URL_FILE: file is empty/),
      "ENCRYPTION_KEY_FILE: missing",
    ]);
  });
});

describe("signing keys", () => {
  const notEd25519 = "must hold an Ed25519 private key in PEM format";
  const rsaPem = () =>
    generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
  const publicPem = () =>
    generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString();

  it.each([
    ["text that is not PEM", () => "made-up-not-a-key"],
    [
      "a broken PEM",
      () =>
        newEd25519Pem()
          .replace(/[A-Za-z]{8}/, "AAAAAAAA")
          .slice(0, 60),
    ],
    ["an RSA key", rsaPem],
    ["an Ed25519 public key", publicPem],
  ])("rejects %s, for either key", (_case, make) => {
    expect(problemsWith({ STAFF_JWT_SIGNING_KEY_FILE: make() })).toEqual([
      `STAFF_JWT_SIGNING_KEY_FILE: ${notEd25519}`,
    ]);
    expect(problemsWith({ SUPPORT_TOKEN_SIGNING_KEY_FILE: make() })).toEqual([
      `SUPPORT_TOKEN_SIGNING_KEY_FILE: ${notEd25519}`,
    ]);
  });

  it("rejects the same key used for both", () => {
    const same = newEd25519Pem();
    expect(
      problemsWith({ STAFF_JWT_SIGNING_KEY_FILE: same, SUPPORT_TOKEN_SIGNING_KEY_FILE: same }),
    ).toEqual([
      "STAFF_JWT_SIGNING_KEY_FILE and SUPPORT_TOKEN_SIGNING_KEY_FILE: must hold two different keys",
    ]);
  });

  it("also spots the same key written in two different PEM forms", () => {
    const pair = generateKeyPairSync("ed25519");
    const pkcs8 = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const windowsLineEndings = pkcs8.replace(/\n/g, "\r\n");
    expect(
      problemsWith({
        STAFF_JWT_SIGNING_KEY_FILE: pkcs8,
        SUPPORT_TOKEN_SIGNING_KEY_FILE: windowsLineEndings,
      }),
    ).toEqual([
      "STAFF_JWT_SIGNING_KEY_FILE and SUPPORT_TOKEN_SIGNING_KEY_FILE: must hold two different keys",
    ]);
  });
});

describe("encryption key", () => {
  const wrong =
    'ENCRYPTION_KEY_FILE: must hold 32 random bytes in base64 (for example from "openssl rand -base64 32")';

  it.each([
    ["31 bytes", randomBytes(31).toString("base64")],
    ["33 bytes", randomBytes(33).toString("base64")],
    ["32 bytes as hex", randomBytes(32).toString("hex")],
    ["32 bytes as base64url", randomBytes(32).toString("base64url")],
    ["base64 without its padding", randomBytes(32).toString("base64").replace(/=+$/, "")],
    ["text that is not base64", "made-up encryption key!"],
  ])("rejects %s", (_case, value) => {
    expect(problemsWith({ ENCRYPTION_KEY_FILE: value })).toEqual([wrong]);
  });
});

describe("keeping values secret", () => {
  const MARKER = "made-up-secret-marker-7f3a";

  it("never puts a secret value into an error message", () => {
    const messages: string[] = [];
    for (const variable of PLATFORM_SECRET_FILES) {
      try {
        FileSecretStore.load(folder.writeAll({ ...testSecretValues(), [variable]: MARKER }));
      } catch (error) {
        messages.push((error as Error).message, String(error), inspect(error));
      }
      try {
        loadSettings({
          ...TEST_VALUES,
          ...folder.writeAll({ ...testSecretValues(), [variable]: MARKER }),
          ADMIN_ALLOWED_IPS: MARKER,
        });
      } catch (error) {
        expect(error).toBeInstanceOf(StartupSettingsError);
        messages.push((error as Error).message);
      }
    }
    // Three of the four secrets have a fixed format, so the marker made those fail.
    expect(messages.length).toBeGreaterThanOrEqual(3);
    for (const message of messages) expect(message).not.toContain(MARKER);
  });

  it("never shows the values when the store is printed or serialised", async () => {
    const values = testSecretValues();
    values.DATABASE_URL_FILE = `postgresql://u:${MARKER}@127.0.0.1:5433/db`;
    const store = FileSecretStore.load(folder.writeAll(values));
    const shown = [
      String(store),
      `${store}`,
      JSON.stringify(store),
      JSON.stringify({ store }),
      inspect(store),
      inspect({ store }, { depth: 5, showHidden: true }),
    ];
    for (const text of shown) {
      expect(text).toContain("[FileSecretStore]");
      expect(text).not.toContain(MARKER);
    }
    expect(await store.get("DATABASE_URL")).toContain(MARKER);
  });

  it("names an unknown secret without any value", async () => {
    const store = FileSecretStore.load(folder.writeAll());
    await expect(store.get("tenant_demo_yesim_token")).rejects.toThrow(
      "tenant_demo_yesim_token: not configured",
    );
  });
});

describe("read-only", () => {
  it.each(["put", "rotate", "delete"] as const)("%s is not supported", async (operation) => {
    const store = FileSecretStore.load(folder.writeAll());
    const call =
      operation === "delete"
        ? store.delete("ENCRYPTION_KEY")
        : store[operation]("ENCRYPTION_KEY", "made-up-value");
    await expect(call).rejects.toThrow(`${operation} is not supported by this store`);
    expect(await store.get("ENCRYPTION_KEY")).not.toBe("made-up-value");
  });
});

describe("startup", () => {
  it("lists config and secret problems together, by name only", () => {
    try {
      loadSettings({ APP_ENV: "production" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StartupSettingsError);
      const message = (error as Error).message;
      expect(message).toContain("ADMIN_ALLOWED_IPS: list at least one");
      for (const variable of PLATFORM_SECRET_FILES)
        expect(message).toContain(`${variable}: missing`);
    }
  });

  it("loads valid settings", async () => {
    const settings = loadSettings({ ...TEST_VALUES, ...folder.writeAll() });
    expect(settings.config.APP_ENV).toBe("development");
    expect(await settings.secrets.get("ENCRYPTION_KEY")).toHaveLength(44);
  });
});
