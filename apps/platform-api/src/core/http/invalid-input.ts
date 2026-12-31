import { UnprocessableEntityException } from "@nestjs/common";
import type { z } from "zod";
import { errorBody } from "./error-body.js";

export interface InputProblem {
  readonly path: string;
  readonly message: string;
}

export const UNKNOWN_FIELD = "Unknown field";

/**
 * Each wrong field's path and what is wrong with it, without anything the caller sent. Zod's
 * messages do not repeat a value, but they do repeat the name of an unknown field, so that
 * one is replaced. A path holds only names from our schemas: do not use z.record for input,
 * because its keys come from the caller.
 */
export function inputProblems(error: z.ZodError): InputProblem[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.code === "unrecognized_keys" ? UNKNOWN_FIELD : issue.message,
  }));
}

/** 422 { error: { code: "invalid_input", details: { problems } } } (see inputProblems). */
export function invalidInput(message: string, error: z.ZodError): UnprocessableEntityException {
  return new UnprocessableEntityException(
    errorBody("invalid_input", message, { problems: inputProblems(error) }),
  );
}
