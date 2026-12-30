import type { PipeTransform } from "@nestjs/common";
import type { z } from "zod";
import { invalidInput } from "./invalid-input.js";

export const INVALID_BODY = "The request body is not valid";

/**
 * Checks a request body against a strict zod object, so an unknown field is refused, and
 * returns the parsed value. On failure: 422 invalid_input (see invalidInput). A missing
 * body is refused too, so a PATCH that is not sent as JSON never looks like "no changes".
 *
 * New endpoints use this one. ZodBodyPipe is the older sign-in and setup format.
 */
export class StrictBodyPipe<T extends z.ZodObject> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    throw invalidInput(INVALID_BODY, result.error);
  }
}
