import { BadRequestException, type PipeTransform } from "@nestjs/common";
import type { z } from "zod";
import { inputProblems, invalidInput } from "./invalid-input.js";

export const INVALID_BODY = "The request body is not valid";

/**
 * Checks a request body against a zod schema and returns the parsed value (unknown fields
 * removed). On failure: 400 { message, problems } (see inputProblems).
 */
export class ZodBodyPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw new BadRequestException({
      message: INVALID_BODY,
      problems: inputProblems(result.error),
    });
  }
}

/**
 * Like ZodBodyPipe, but answers in the standard error shape used by new endpoints: 422
 * invalid_input (see invalidInput).
 */
export class ZodStandardBodyPipe<T extends z.ZodType> implements PipeTransform<
  unknown,
  z.infer<T>
> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw invalidInput(INVALID_BODY, result.error);
  }
}
