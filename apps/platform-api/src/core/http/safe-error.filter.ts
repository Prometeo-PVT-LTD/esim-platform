import type { ServerResponse } from "node:http";
import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { z } from "zod";
import { REQUEST_ID_HEADER } from "../request-id.js";
import { describeUnexpectedError } from "../unexpected-error.js";
import { errorBody, type StandardError } from "./error-body.js";

/** The two shapes our own code throws, and nothing else: an extra field is not ours. */
const OUR_BODY = z.union([
  z.strictObject({
    error: z.strictObject({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  // Older sign-in and setup errors. The body check adds the list of problems.
  z.strictObject({ message: z.string(), problems: z.array(z.unknown()).optional() }),
]);

const FIXED: Readonly<Record<number, StandardError>> = {
  400: errorBody(
    "invalid_input",
    "The request could not be read. The body must be valid JSON and the address correctly encoded",
  ),
  401: errorBody("unauthorized", "Not signed in"),
  403: errorBody("forbidden", "You do not have access to this"),
  404: errorBody("not_found", "There is nothing at this address"),
  409: errorBody("conflict", "This does not fit the current state"),
  413: errorBody("invalid_input", "The request body is too large"),
  415: errorBody("invalid_input", "The type, charset or encoding of the body is not supported"),
  429: errorBody("too_many_attempts", "Too many attempts. Try again later"),
  503: errorBody("unavailable", "This is not available right now. Try again later"),
};
const OTHER_4XX = errorBody("invalid_input", "The request is not valid");
const OTHER_5XX = errorBody("internal_error", "Something went wrong. Try again later");

/**
 * Answers every error of every route, also those from before a route is found, such as broken
 * JSON. Our own errors pass unchanged. Any other error can quote what the caller sent, so it
 * keeps its status and gets a fixed text. Unexpected ones are logged without their message.
 */
@Catch()
export class SafeErrorFilter implements ExceptionFilter {
  readonly #logger = new Logger("Errors");

  constructor(private readonly adapterHost: HttpAdapterHost) {}

  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<ServerResponse>();
    const status = statusOf(error);
    let body: unknown = error instanceof HttpException ? error.getResponse() : undefined;
    if (!OUR_BODY.safeParse(body).success) {
      body = FIXED[status] ?? (status < 500 ? OTHER_4XX : OTHER_5XX);
      if (status >= 500 || !(error instanceof HttpException)) {
        const requestId = String(response.getHeader(REQUEST_ID_HEADER) ?? "none");
        this.#logger.error(
          `Unexpected error, request ${requestId}: ${describeUnexpectedError(error)}`,
        );
      }
    }
    const { httpAdapter } = this.adapterHost;
    if (httpAdapter.isHeadersSent(response)) httpAdapter.end(response);
    else httpAdapter.reply(response, body, status);
  }
}

/** The status of Nest's errors and of http-errors, which libraries throw; otherwise 500. */
function statusOf(error: unknown): number {
  if (error instanceof HttpException) return error.getStatus();
  if (!(error instanceof Error)) return 500;
  const { status, statusCode, expose } = error as Error & Record<string, unknown>;
  const isHttpError =
    typeof expose === "boolean" &&
    status === statusCode &&
    Number.isInteger(statusCode) &&
    (statusCode as number) >= 400 &&
    (statusCode as number) < 600;
  return isHttpError ? (statusCode as number) : 500;
}
