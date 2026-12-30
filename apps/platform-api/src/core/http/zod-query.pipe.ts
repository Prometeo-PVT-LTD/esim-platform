import type { PipeTransform } from "@nestjs/common";
import type { z } from "zod";
import { invalidInput } from "./invalid-input.js";

export const INVALID_QUERY = "The query is not valid";

/**
 * Checks a request's query string against a zod schema and returns the parsed value. On
 * failure: 422 invalid_input (see invalidInput).
 */
export class ZodQueryPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw invalidInput(INVALID_QUERY, result.error);
  }
}
