import {
  BadRequestException,
  type PipeTransform,
  UnprocessableEntityException,
} from "@nestjs/common";
import type { z } from "zod";
import { errorBody } from "./error-body.js";

export const INVALID_BODY = "The request body is not valid";

/**
 * Checks a request body against a zod schema and returns the parsed value (unknown fields
 * removed). On failure: 400 with each wrong field's path and zod's message, which
 * describes the problem without repeating the value.
 */
export class ZodBodyPipe<T extends z.ZodType> implements PipeTransform<unknown, z.infer<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw new BadRequestException({
      message: INVALID_BODY,
      problems: result.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
      })),
    });
  }
}

/**
 * Like ZodBodyPipe, but answers in the standard error shape used by new endpoints: 422
 * { error: { code: "invalid_input", details: { problems } } }, each problem naming the
 * field and describing what is wrong without repeating the value.
 */
export class ZodStandardBodyPipe<T extends z.ZodType> implements PipeTransform<
  unknown,
  z.infer<T>
> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.infer<T> {
    const result = this.schema.safeParse(value ?? {});
    if (result.success) return result.data;
    throw new UnprocessableEntityException(
      errorBody("invalid_input", INVALID_BODY, {
        problems: result.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          message: issue.message,
        })),
      }),
    );
  }
}
