import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src", import.meta.url));

/** Every source file that starting this one loads. Type-only imports load nothing. */
function loadedFrom(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const code = readFileSync(file, "utf8");
    for (const [, kind, path] of code.matchAll(
      /^(?:import|export)\s+(type\s)?(?:[^;]*?\sfrom\s+)?"(\.[^"]+)";/gm,
    )) {
      if (!kind && !path!.includes("/generated/")) {
        visit(resolve(dirname(file), path!.replace(/\.js$/, ".ts")));
      }
    }
  };
  visit(resolve(src, entry));
  return [...seen].map((file) => relative(src, file));
}

const workerOnly = (file: string) =>
  /^modules\/(deploy|secrets|maintenance|tenants\/worker)\//.test(file) ||
  file.startsWith("modules/worker-calls/worker/") ||
  file.includes("provisioning-worker");

describe("the split between the API and the worker", () => {
  it("never loads the deploy, secrets, maintenance or tenants/worker code in the API", () => {
    const files = loadedFrom("main.api.ts");
    expect(files).toContain("modules/provisioning/provisioning.module.ts");
    expect(files).toContain("modules/worker-calls/worker-call-client.ts");
    expect(files.filter(workerOnly)).toEqual([]);
  });

  it("loads them in the worker", () => {
    const files = loadedFrom("main.worker.ts");
    expect(files).toContain("modules/deploy/deploy.module.ts");
    expect(files).toContain("modules/secrets/secrets.module.ts");
    expect(files).toContain("modules/tenants/worker/tenant-api-client.ts");
    expect(files).toContain("modules/worker-calls/worker/worker-call-server.ts");
  });

  it("never loads the tenant, plan or provisioning endpoints in the worker", () => {
    const files = loadedFrom("main.worker.ts");
    expect(
      files.filter((file) => /^modules\/(tenants|plans|provisioning)\/.*controller/.test(file)),
    ).toEqual([]);
  });
});
