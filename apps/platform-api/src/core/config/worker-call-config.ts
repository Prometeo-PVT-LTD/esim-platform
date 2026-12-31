import { isAbsolute } from "node:path";
import { readSecretFile } from "../secrets/file-secret-store.js";

/** The settings for calls from the API to the worker. Both of them, or none. */
export const WORKER_CALL_VARIABLES = ["WORKER_CALL_SOCKET", "WORKER_CALL_KEY_FILE"] as const;

/** Where the API reaches the worker, and how it proves itself. Frozen after it is checked. */
export interface WorkerCallConfig {
  /** Path of the Unix socket that only the API and the worker share. */
  readonly socketPath: string;
  /** Used for these calls and nothing else. A function, so printing the config never shows it. */
  readonly key: () => string;
}

/** Thrown when the settings are incomplete or invalid. Never includes the key. */
export class WorkerCallConfigError extends Error {
  override readonly name = "WorkerCallConfigError";

  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid settings for calls to the worker. Fix these:\n${problems
        .map((p) => `  - ${p}`)
        .join("\n")}`,
    );
  }
}

/** A longer path does not fit in a socket address (104 bytes on macOS, 108 on Linux). */
const MAX_PATH_BYTES = 103;
/** 32 random bytes in hex. */
const KEY = /^[0-9a-f]{64}$/;

/**
 * Reads the settings. Returns null when neither is set: the app then starts, but the secrets
 * from the new-tenant form cannot be stored.
 */
export function loadWorkerCallConfig(env: NodeJS.ProcessEnv): WorkerCallConfig | null {
  const socketPath = env.WORKER_CALL_SOCKET?.trim() ?? "";
  const keyFile = env.WORKER_CALL_KEY_FILE?.trim() ?? "";
  if (!socketPath && !keyFile) return null;

  const problems: string[] = [];
  if (!socketPath) problems.push("WORKER_CALL_SOCKET: missing");
  else if (!isAbsolute(socketPath)) problems.push("WORKER_CALL_SOCKET: must be an absolute path");
  else if (Buffer.byteLength(socketPath) > MAX_PATH_BYTES) {
    problems.push(`WORKER_CALL_SOCKET: must be at most ${MAX_PATH_BYTES} bytes long`);
  }

  let key = "";
  if (!keyFile) problems.push("WORKER_CALL_KEY_FILE: missing");
  else {
    const file = readSecretFile("WORKER_CALL_KEY_FILE", keyFile);
    if ("problem" in file) problems.push(file.problem);
    else if (KEY.test(file.value)) key = file.value;
    else {
      problems.push(
        'WORKER_CALL_KEY_FILE: must hold 32 random bytes in hex (for example from "openssl rand -hex 32")',
      );
    }
  }

  if (problems.length > 0) throw new WorkerCallConfigError(problems);
  return Object.freeze({ socketPath, key: () => key });
}
