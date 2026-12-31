import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SSH_KEY_PROBLEMS, sshKeyProblem } from "../src/core/ssh-private-key.js";
import { newEd25519Pem, newSshKey } from "./test-settings.js";

/** A real key from ssh-keygen. Its files exist only for a moment, outside the repo. */
function keygen(phrase: string, ...options: string[]): { key: string; pub: string } {
  const dir = mkdtempSync(join(tmpdir(), "ssh-key-test-"));
  try {
    const file = join(dir, "made");
    execFileSync("ssh-keygen", ["-q", ...options, "-N", phrase, "-f", file]);
    const read = (path: string) => readFileSync(path, "utf8").trim();
    return { key: read(file), pub: read(`${file}.pub`) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PHRASE = "purple walrus";
const ED25519 = ["-t", "ed25519"];
const RSA = ["-t", "rsa", "-b", "2048"];
const RSA_PEM = [...RSA, "-m", "PEM"];
const RSA_PKCS8 = [...RSA, "-m", "PKCS8"];
const ECDSA = ["-t", "ecdsa"];
const ECDSA_PEM = [...ECDSA, "-m", "PEM"];

/** The standard form of "BEGIN EC PRIVATE KEY". The ssh-keygen of macOS writes another one. */
const newEcPem = (namedCurve: string, phrase?: string) =>
  generateKeyPairSync("ec", { namedCurve })
    .privateKey.export({
      format: "pem",
      type: "sec1",
      ...(phrase && { cipher: "aes-128-cbc", passphrase: phrase }),
    })
    .toString();

/** A failure shows only the answer, never the key. */
const check = (text: string) => sshKeyProblem(text.trim());
const withoutLine = (key: string, index: number) => {
  const lines = key.split("\n");
  lines.splice(index, 1);
  return lines.join("\n");
};

describe("sshKeyProblem", () => {
  describe.each([
    ["OpenSSH ed25519", ED25519],
    ["OpenSSH RSA", RSA],
    ["older RSA PEM", RSA_PEM],
    ["OpenSSH ECDSA", ECDSA],
    ["OpenSSH ECDSA 384", [...ECDSA, "-b", "384"]],
    ["OpenSSH ECDSA 521", [...ECDSA, "-b", "521"]],
  ])("%s", (_name, options) => {
    const { key, pub } = keygen("", ...options);

    it("is accepted without a passphrase", () => expect(check(key)).toBeNull());

    it("is refused with a passphrase", () =>
      expect(check(keygen(PHRASE, ...options).key)).toBe(SSH_KEY_PROBLEMS.passphrase));

    it("is refused when it is the public key", () =>
      expect(check(pub)).toBe(SSH_KEY_PROBLEMS.publicKey));

    it("is refused twice, or with another key", () => {
      expect(check(`${key}\n${key}`)).toBe(SSH_KEY_PROBLEMS.twoKeys);
      expect(check(`${key}\n${newSshKey()}`)).toBe(SSH_KEY_PROBLEMS.twoKeys);
    });

    it("is refused when any part is cut off", () => {
      const lines = key.split("\n");
      const cut = lines.map((_line, index) => withoutLine(key, index));
      cut.push(key.slice(0, key.length / 2));
      // Half the key, but with a good last line.
      cut.push([...lines.slice(0, Math.ceil(lines.length / 2)), lines.at(-1)].join("\n"));
      expect(cut.map(check)).toEqual(cut.map(() => SSH_KEY_PROBLEMS.notAKey));
    });

    it("is refused with other text around it", () => {
      expect(check(`${key}\npurple`)).toBe(SSH_KEY_PROBLEMS.notAKey);
      expect(check(`purple\n${key}`)).toBe(SSH_KEY_PROBLEMS.notAKey);
      expect(check(`${key}\n${pub}`)).toBe(SSH_KEY_PROBLEMS.notAKey);
    });
  });

  describe("a format that is not supported", () => {
    it.each([
      ["BEGIN PRIVATE KEY, RSA", () => keygen("", ...RSA_PKCS8).key],
      ["BEGIN PRIVATE KEY, ed25519", newEd25519Pem],
      ["BEGIN EC PRIVATE KEY", () => keygen("", ...ECDSA_PEM).key],
      ["BEGIN EC PRIVATE KEY, standard 256", () => newEcPem("prime256v1")],
      ["BEGIN EC PRIVATE KEY, standard 384", () => newEcPem("secp384r1")],
      ["BEGIN EC PRIVATE KEY, standard 521", () => newEcPem("secp521r1")],
    ])("%s: says which one is needed and how to convert it", (_name, make) => {
      const problem = check(make());
      expect(problem).toBe(SSH_KEY_PROBLEMS.wrongFormat);
      expect(problem).toContain("BEGIN OPENSSH PRIVATE KEY");
      expect(problem).toContain("run this on the copy");
      expect(problem).toContain('ssh-keygen -p -N "" -f');
    });

    it.each([
      ["BEGIN ENCRYPTED PRIVATE KEY", RSA_PKCS8],
      ["BEGIN EC PRIVATE KEY", ECDSA_PEM],
    ])("%s with a passphrase: says that first", (_name, options) =>
      expect(check(keygen(PHRASE, ...options).key)).toBe(SSH_KEY_PROBLEMS.passphrase),
    );

    it("BEGIN EC PRIVATE KEY, standard, with a passphrase: says that first", () =>
      expect(check(newEcPem("prime256v1", PHRASE))).toBe(SSH_KEY_PROBLEMS.passphrase));

    it("the command in the message really converts it", () => {
      const dir = mkdtempSync(join(tmpdir(), "ssh-key-test-"));
      try {
        const file = join(dir, "made");
        execFileSync("ssh-keygen", ["-q", ...RSA_PKCS8, "-N", "", "-f", file]);
        execFileSync("ssh-keygen", ["-p", "-N", "", "-f", file], { stdio: "ignore" });
        expect(check(readFileSync(file, "utf8"))).toBeNull();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("refuses a public key in PEM", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(check(pem)).toBe(SSH_KEY_PROBLEMS.publicKey);
  });

  it.each(["", "purple walrus", "-----BEGIN", "purple\u0000walrus"])(
    "refuses the plain text %j",
    (text) => expect(check(text)).toBe(SSH_KEY_PROBLEMS.notAKey),
  );
});
