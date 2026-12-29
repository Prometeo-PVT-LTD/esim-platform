import { describe, expect, it } from "vitest";
import {
  checkWorkflowSteps,
  PLATFORM_WORKFLOW_STEPS,
} from "../src/modules/provisioning/workflow-steps.js";

describe("checkWorkflowSteps", () => {
  it("accepts the platform's own lists and a normal one", () => {
    checkWorkflowSteps(PLATFORM_WORKFLOW_STEPS);
    checkWorkflowSteps({ create: ["validate", "create_database"] });
  });

  it.each([
    ["no steps", []],
    ["a repeated step", ["validate", "validate"]],
    ["a bad name", ["Validate"]],
    ["the reserved clean-up step", ["validate", "clean_up"]],
  ])("refuses %s", (_, steps) => {
    expect(() => checkWorkflowSteps({ create: steps })).toThrow(/^Workflow create/);
  });
});
