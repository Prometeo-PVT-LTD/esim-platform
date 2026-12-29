import { describe, expect, it } from "vitest";
import { DeployInputError } from "../src/modules/deploy/deploy-adapter.js";
import { PodmanTimeoutError } from "../src/modules/deploy/podman/podman-errors.js";
import {
  NeedsPersonError,
  safeStepError,
  StepError,
} from "../src/modules/provisioning/step-errors.js";
import { checkWorkflows } from "../src/modules/provisioning/workflow.js";

const SECRET = "FAKE-SECRET-123";

describe("safeStepError", () => {
  it("keeps the message of our own errors", () => {
    expect(safeStepError(new NeedsPersonError("Yesim error 9: IP not allowlisted"))).toBe(
      "Yesim error 9: IP not allowlisted",
    );
    expect(safeStepError(new DeployInputError("Missing secrets: a"))).toBe("Missing secrets: a");
    expect(safeStepError(new PodmanTimeoutError("start", "container x", "no answer"))).toBe(
      "Podman could not start container x: no answer",
    );
  });

  it("keeps only the class name of any other error", () => {
    class DriverError extends Error {}
    expect(safeStepError(new DriverError(SECRET))).toBe("Unexpected error (DriverError)");
    expect(safeStepError(Object.assign(new TypeError(SECRET), { name: SECRET }))).toBe(
      "Unexpected error (TypeError)",
    );
    for (const thrown of [SECRET, { message: SECRET }, null, undefined]) {
      expect(safeStepError(thrown)).toBe("Unexpected error (unknown type)");
    }
  });

  it("never adds the cause, and makes the text safe to store", () => {
    const error = new StepError("Bad\u0000 input", { cause: new Error(SECRET) });
    expect(safeStepError(error)).toBe("Bad input");
    expect(safeStepError(new StepError("x".repeat(5000)))).toHaveLength(1000);
  });
});

describe("checkWorkflows", () => {
  const step = (key: string) => ({ key, run: async () => undefined });
  const cleanUp = { run: async () => undefined };

  it("accepts the same steps in the same order", () => {
    checkWorkflows({ create: { steps: [step("a"), step("b")], cleanUp } }, { create: ["a", "b"] });
  });

  it.each([
    [
      "another order",
      { create: { steps: [step("b"), step("a")], cleanUp } },
      { create: ["a", "b"] },
    ],
    ["names without code", {}, { create: ["a"] }],
    ["code without names", { create: { steps: [step("a")], cleanUp } }, {}],
  ])("refuses %s", (_, workflows, names) => {
    expect(() => checkWorkflows(workflows, names)).toThrow(/Workflow create/);
  });
});
