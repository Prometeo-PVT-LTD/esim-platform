import { UnprocessableEntityException } from "@nestjs/common";
import type { z } from "zod";
import { errorBody } from "./error-body.js";

/**
 * 422 { error: { code: "invalid_input", details: { problems } } }, with each wrong field's
 * path and zod's message, which describes the problem without repeating the value.
 */
export function invalidInput(message: string, error: z.ZodError): UnprocessableEntityException {
  return new UnprocessableEntityException(
    errorBody("invalid_input", message, {
      problems: error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    }),
  );
}
