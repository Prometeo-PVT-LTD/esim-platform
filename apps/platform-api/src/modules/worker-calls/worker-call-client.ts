import { request as httpRequest } from "node:http";
import type { WorkerCallConfig } from "../../core/config/worker-call-config.js";
import { REQUEST_ID_HEADER } from "../../core/request-id.js";
import {
  FORM_SECRET_PATH,
  type FormSecretRequest,
  type FormSecretResult,
  formSecretResultSchema,
  WORKER_KEY_HEADER,
} from "./worker-call.js";

/** For the whole call, reading the answer included. */
const TIMEOUT_MS = 10_000;
/** No answer of the worker is near this size. */
const MAX_ANSWER_BYTES = 10_000;

export type WorkerCallProblem =
  /** WORKER_CALL_SOCKET and WORKER_CALL_KEY_FILE are not set. */
  | "worker_not_set_up"
  /** No connection, or it broke: the worker is down. */
  | "worker_unreachable"
  /** No answer in time. The secret may still have been stored; storing it again is safe. */
  | "worker_timeout"
  /** The slug or the secret belongs to another tenant (409). */
  | "worker_conflict"
  /** Any other status than 200, such as 401, 400 or 503. */
  | "worker_refused"
  /** The answer is not what we agreed. */
  | "worker_bad_answer";

/**
 * A call to the worker that did not work. Safe to log: it holds the problem and the status
 * only, never the key, the body or the original error.
 */
export class WorkerCallError extends Error {
  override readonly name = "WorkerCallError";

  constructor(
    /** Also what errorCode() gives. */
    readonly code: WorkerCallProblem,
    readonly status: number | null = null,
  ) {
    super(`Worker call: ${code}${status === null ? "" : ` (HTTP ${status})`}`);
  }
}

/**
 * Sends the secrets of the new-tenant form to the worker, the only one that may write them to
 * Podman. It logs nothing.
 *
 * Inside a transaction, call it BEFORE the transaction writes an audit row: the worker may
 * write one too, and it would wait for that transaction until the time is up.
 */
export class WorkerCallClient {
  constructor(
    private readonly config: WorkerCallConfig | null,
    private readonly timeoutMs: number = TIMEOUT_MS,
  ) {}

  /** False when WORKER_CALL_SOCKET and WORKER_CALL_KEY_FILE are not set: every call fails. */
  get isSetUp(): boolean {
    return this.config !== null;
  }

  /** Stores the secret, or replaces it. Can be repeated. Throws a WorkerCallError. */
  async storeFormSecret(request: FormSecretRequest, requestId: string): Promise<FormSecretResult> {
    if (!this.config) throw new WorkerCallError("worker_not_set_up");
    const { tenantId, slug, purpose, value } = request;
    const body = JSON.stringify({ tenantId, slug, purpose, value });
    const { status, text } = await this.#send(this.config, body, requestId);
    if (status === 409) throw new WorkerCallError("worker_conflict", status);
    if (status !== 200) throw new WorkerCallError("worker_refused", status);
    const answer = formSecretResultSchema.safeParse(parseJson(text));
    if (!answer.success) throw new WorkerCallError("worker_bad_answer", status);
    return answer.data;
  }

  #send(config: WorkerCallConfig, body: string, requestId: string) {
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const signal = AbortSignal.timeout(this.timeoutMs);
      // The original error is dropped: it can hold parts of the request.
      const fail = () =>
        reject(new WorkerCallError(signal.aborted ? "worker_timeout" : "worker_unreachable"));
      const req = httpRequest(
        {
          socketPath: config.socketPath,
          method: "POST",
          path: FORM_SECRET_PATH,
          headers: {
            Host: "worker",
            [WORKER_KEY_HEADER]: config.key(),
            [REQUEST_ID_HEADER]: requestId,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
          agent: false,
          signal,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
            if (text.length <= MAX_ANSWER_BYTES) return;
            reject(new WorkerCallError("worker_bad_answer", res.statusCode));
            req.destroy();
          });
          res.on("error", fail);
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
