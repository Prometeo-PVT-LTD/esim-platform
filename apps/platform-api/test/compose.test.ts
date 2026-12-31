import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const compose = readFileSync(new URL("../../../infra/compose.yaml", import.meta.url), "utf8");

/** The text of each service, without comments. */
const services = new Map(
  compose
    .slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nsecrets:\n"))
    .replace(/^\s*#.*\n/gm, "")
    .split(/^ {2}(?=[a-z-]+:\n)/m)
    .slice(1)
    .map((text): [string, string] => [text.slice(0, text.indexOf(":")), text]),
);

describe("infra/compose.yaml", () => {
  it("gives the volume of the worker's socket only to the worker and, read-only, the API", () => {
    expect([...services.keys()]).toEqual([
      "postgres",
      "tenant-postgres",
      "platform-api",
      "platform-worker",
      "platform-admin",
    ]);
    const mounts = [...services].flatMap(([name, text]) =>
      [...text.matchAll(/- (worker-calls:.*)/g)].map(([, mount]) => `${name} ${mount}`),
    );
    expect(mounts).toEqual([
      "platform-api worker-calls:/run/worker-calls:ro",
      "platform-worker worker-calls:/run/worker-calls",
    ]);
  });

  it("never turns SELinux off for the API", () => {
    expect(services.get("platform-api")).not.toMatch(/security_opt|label=disable|userns_mode/);
  });
});
