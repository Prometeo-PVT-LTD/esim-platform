import { UnprocessableEntityException, type PipeTransform } from "@nestjs/common";
import type { z } from "zod";
import { errorBody } from "./error-body.js";

export const INVALID_QUERY = "The query is not valid";

/**
 * Checks a request's query string against a zod schema and returns the parsed value. On
 * failure: 422 { error: { code: "invalid_input", details: { problems } } }, with each wrong
 * parameter's name and zod's message, which describes the problem without the value.
 */
export class ZodQueryPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw new UnprocessableEntityException(
      errorBody("invalid_input", INVALID_QUERY, {
        problems: result.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      }),
    );
  }
}
