import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createParamDecorator, type ExecutionContext, type INestApplication } from "@nestjs/common";

/** The header that carries the request id, in requests and responses. */
export const REQUEST_ID_HEADER = "X-Request-Id";

/** 1 to 200 visible ASCII characters (no spaces). */
const VALID_REQUEST_ID = /^[\x21-\x7e]{1,200}$/;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === "string" && VALID_REQUEST_ID.test(value);
}

/** The caller's X-Request-Id if it is valid, otherwise a new UUID. */
export function normalizeRequestId(value: string | string[] | undefined): string {
  return isValidRequestId(value) ? value : randomUUID();
}

const requestIds = new WeakMap<object, string>();

/**
 * Gives every request an id and returns it in the response. Call it right after the app
 * is created: it then runs before everything else, so refused requests, unknown paths
 * and the API documentation get an id too.
 */
export function setupRequestId(app: INestApplication): void {
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const id = normalizeRequestId(req.headers[REQUEST_ID_HEADER.toLowerCase()]);
    requestIds.set(req, id);
    res.setHeader(REQUEST_ID_HEADER, id);
    next();
  });
}

/** The id of a request. Throws if setupRequestId was not called for this app. */
export function requestIdOf(req: object): string {
  const id = requestIds.get(req);
  if (id === undefined) throw new Error("The request has no id: call setupRequestId(app) first");
  return id;
}

/** Controller parameter holding the request's id, to pass on to the audit writer. */
export const RequestId = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  requestIdOf(context.switchToHttp().getRequest<object>()),
);
