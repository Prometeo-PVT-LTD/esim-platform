import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

// Always in a temporary folder: the script works on the folder above its own.
const SCRIPT = fileURLToPath(new URL("../../../scripts/dev-secrets.sh", import.meta.url));
const NEW_FILE = "worker_call_key";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dev-secrets-"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(SCRIPT, join(root, "scripts", "dev-secrets.sh"));
  writeFileSync(
    join(root, ".env"),
    "PLATFORM_DB_NAME=made_up\nPLATFORM_DB_USER=made_up\nPLATFORM_DB_PASSWORD=made-up\n",
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = () =>
  execFileSync("sh", [join(root, "scripts", "dev-secrets.sh")], { encoding: "utf8" });
const files = () => readdirSync(join(root, ".secrets")).sort();
/** The content and the time of the last change of every file. */
const state = () =>
  files().map((name) => {
    const path = join(root, ".secrets", name);
    return [name, readFileSync(path, "utf8"), statSync(path).mtimeMs, statSync(path).ino];
  });

it("adds only the missing key and leaves every other file as it is", () => {
  run();
  rmSync(join(root, ".secrets", NEW_FILE));
  const before = state();
  expect(before).toHaveLength(9);

  const output = run();
  expect(output.match(/^created:.*/gm)).toEqual([`created: .secrets/${NEW_FILE}`]);
  expect(state().filter(([name]) => name !== NEW_FILE)).toEqual(before);
  const path = join(root, ".secrets", NEW_FILE);
  const made = readFileSync(path, "utf8");
  expect(made).toMatch(/^[0-9a-f]{64}\n$/);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(output).not.toContain(made.trim());
});

it("changes nothing when it runs again, not even files with other content", () => {
  run();
  writeFileSync(join(root, ".secrets", NEW_FILE), "my own text\n");
  const before = state();
  expect(run()).not.toContain("created:");
  expect(state()).toEqual(before);
});
