import { createHash, timingSafeEqual } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { DeployNotConfiguredError } from "../../../core/config/deploy-config.js";
import type { WorkerCallConfig } from "../../../core/config/worker-call-config.js";
import { errorBody } from "../../../core/http/error-body.js";
import { normalizeRequestId, REQUEST_ID_HEADER } from "../../../core/request-id.js";
import { describeUnexpectedError } from "../../../core/unexpected-error.js";
import { isUuid } from "../../../core/uuid.js";
import { PodmanError } from "../../deploy/podman/podman-errors.js";
import { FORM_PURPOSES } from "../../secrets/secret-names.js";
import { InvalidTenantRefError, TenantRef } from "../../secrets/tenant-ref.js";
import { FORM_SECRET_PATH, WORKER_KEY_HEADER } from "../worker-call.js";
import {
  CallerGoneError,
  FormSecretConflictError,
  type FormSecretWriter,
} from "./form-secret-writer.js";

/** The largest secret is an SSH key of a few kilobytes. */
const MAX_BODY_BYTES = 32 * 1024;
/** To receive a whole request. The caller waits 10 seconds for its answer. */
const RECEIVE_MS = 10_000;
/** How long a stopping worker waits for calls in progress. */
const STOP_WAIT_MS = 10_000;
const PROBE_MS = 2_000;

const requestSchema = z.strictObject({
  tenantId: z.string().refine(isUuid),
  slug: z.string(),
  purpose: z.enum(FORM_PURPOSES),
  value: z.string().refine((value) => value.trim() !== ""),
});

/** Thrown at startup when the socket's path cannot be used. The worker then stops. */
export class WorkerSocketError extends Error {
  override readonly name = "WorkerSocketError";
}

/** An answer other than 200. The texts are fixed: nothing from the request is in them. */
class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    text: string,
  ) {
    super(text);
  }
}

const INVALID = new Refusal(
  400,
  "invalid_input",
  `The body must be JSON with tenantId, slug, purpose (${FORM_PURPOSES.join(", ")}) and a value`,
);
const TOO_LARGE = new Refusal(413, "invalid_input", "The request is too large");

/**
 * Answers the API's calls on the Unix socket. The key is checked before the body is read.
 * Nothing from a body is ever in an answer or a log.
 */
export class WorkerCallServer implements OnModuleInit, OnModuleDestroy {
  readonly #logger = new Logger("WorkerCalls");
  readonly #keyHash: Buffer | null;
  #server: Server | null = null;

  constructor(
    private readonly config: WorkerCallConfig | null,
    private readonly writer: Pick<FormSecretWriter, "store">,
    private readonly stopWaitMs: number = STOP_WAIT_MS,
  ) {
    this.#keyHash = config && sha256(config.key());
  }

  /** Before the queues start, so a second worker stops before it takes any work. */
  async onModuleInit(): Promise<void> {
    if (!this.config) {
      this.#logger.warn(
        "Calls from the API are not set up, so the new-tenant form cannot store its secrets. " +
          "Set WORKER_CALL_SOCKET and WORKER_CALL_KEY_FILE on the API and the worker",
      );
      return;
    }
    const path = this.config.socketPath;
    await removeOldSocket(path);
    const server = createServer(
      { requestTimeout: RECEIVE_MS, headersTimeout: RECEIVE_MS, connectionsCheckingInterval: 1000 },
      (req, res) => void this.#answer(req, res),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) =>
        reject(new WorkerSocketError(`Cannot open the socket ${path} (${error.code})`)),
      );
      // The API runs as another user in its container. The key protects the socket.
      server.listen({ path, readableAll: true, writableAll: true }, resolve);
    });
    this.#server = server;
  }

  /** Takes no new calls and lets the ones in progress finish. Also removes the socket file. */
  async onModuleDestroy(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    this.#server = null;
    const timer = setTimeout(() => server.closeAllConnections(), this.stopWaitMs);
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(timer);
  }

  async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Also stops a body that is still coming in once the answer is sent.
    res.shouldKeepAlive = false;
    const requestId = normalizeRequestId(req.headers[REQUEST_ID_HEADER.toLowerCase()]);
    const callerGone = new AbortController();
    res.on("close", () => callerGone.abort());
    try {
      if (!this.#hasKey(req)) throw new Refusal(401, "unauthorized", "The key is wrong");
      if (req.method !== "POST" || req.url !== FORM_SECRET_PATH) {
        throw new Refusal(404, "not_found", "There is nothing at this address");
      }
      const input = requestSchema.safeParse(parseJson(await readBody(req)));
      if (!input.success) throw INVALID;
      const { tenantId, slug, purpose, value } = input.data;
      const result = await this.writer.store(TenantRef.of(tenantId, slug), purpose, value, {
        requestId,
        callerGone: callerGone.signal,
      });
      this.#logger.log(`Secret ${result.name} ${result.result}, request ${requestId}`);
      send(res, 200, result);
    } catch (error) {
      if (error instanceof CallerGoneError || error instanceof BrokenRequestError) {
        res.destroy();
        return;
      }
      const { status, code, message } = this.#refusal(error, requestId);
      send(res, status, errorBody(code, message));
    }
  }

  #hasKey(req: IncomingMessage): boolean {
    const given = req.headers[WORKER_KEY_HEADER];
    // Hashes have the same length, so the comparison always takes the same time.
    return typeof given === "string" && timingSafeEqual(sha256(given), this.#keyHash!);
  }

  #refusal(error: unknown, requestId: string): Refusal {
    if (error instanceof Refusal) return error;
    if (error instanceof InvalidTenantRefError) return INVALID;
    if (error instanceof FormSecretConflictError) {
      return new Refusal(409, "conflict", "The slug or the secret belongs to another tenant");
    }
    // Errors of the Podman client name the action and the secret, never its value.
    const problem =
      error instanceof PodmanError || error instanceof DeployNotConfiguredError
        ? error.message
        : describeUnexpectedError(error);
    this.#logger.error(`A secret was not stored, request ${requestId}: ${problem}`);
    return new Refusal(503, "unavailable", "The secret could not be stored. Try again later");
  }
}

/** The connection broke while the body came in, so there is nobody to answer. */
class BrokenRequestError extends Error {}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

function send(res: ServerResponse, status: number, body: object): void {
  if (res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) throw TOO_LARGE;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(TOO_LARGE);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => reject(new BrokenRequestError()));
  });
}

/** The parser's own message quotes the text, so it is dropped. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw INVALID;
  }
}

/**
 * Removes the socket file that a killed worker left behind. Stops with an error when a worker
 * still answers on it, and never removes anything that is not a socket.
 */
async function removeOldSocket(path: string): Promise<void> {
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw new WorkerSocketError(`Cannot look at the socket ${path} (${error.code})`);
  });
  if (!file) return;
  if (!file.isSocket()) {
    throw new WorkerSocketError(
      `${path} is not a socket. It was left alone: check WORKER_CALL_SOCKET`,
    );
  }
  const answer = await probe(path);
  if (answer === "ENOENT") return;
  if (answer === "connected") {
    throw new WorkerSocketError(
      `Another worker already answers on ${path}. Stop it before you start this one`,
    );
  }
  // Only this answer proves that nobody listens any more.
  if (answer !== "ECONNREFUSED") {
    throw new WorkerSocketError(`Cannot tell whether a worker still uses ${path} (${answer})`);
  }
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw new WorkerSocketError(`Cannot remove the old socket ${path} (${error.code})`);
    }
  });
}

/** "connected", or the code of the error. */
function probe(path: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const done = (answer: string) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(PROBE_MS, () => done("no answer"));
    socket.on("connect", () => done("connected"));
    socket.on("error", (error: NodeJS.ErrnoException) => done(error.code ?? "unknown"));
  });
}
