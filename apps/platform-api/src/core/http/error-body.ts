import { z } from "zod";

/**
 * The standard error body, { "error": { code, message, details? } }. New errors use it; the
 * older sign-in and setup errors still send { "message": … } until they are aligned.
 */
export interface StandardError {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  };
}

export function errorBody(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): StandardError {
  return { error: { code, message, ...(details && { details }) } };
}

export const standardErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
