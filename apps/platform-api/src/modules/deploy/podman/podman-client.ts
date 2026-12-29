import { request as httpRequest } from "node:http";
import { DeployNotConfiguredError } from "../../../core/config/deploy-config.js";
import {
  PodmanError,
  PodmanNotFoundError,
  PodmanTimeoutError,
  PodmanUnavailableError,
} from "./podman-errors.js";

/** Podman 4 and later answer on this path. CI runs 4.9.3, so only use what it knows. */
const API = "/v4.0.0/libpod";

const DEFAULT_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 10 * 60_000;
/** No answer we read is near this size. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export type Labels = Readonly<Record<string, string>>;

export interface PodmanSecret {
  readonly id: string;
  readonly name: string;
  readonly labels: Labels;
  /**
   * When its value was last stored: the newer of Podman's two dates, because replacing a secret
   * keeps its creation date. Null if Podman gave no usable date.
   */
  readonly changedAt: Date | null;
}

/** The parts of a container's details that we use. */
export interface PodmanContainer {
  readonly id: string;
  readonly name: string;
  readonly labels: Labels;
  /**
   * For example "created" or "running". A container that ended is "stopped" for a moment
   * and then "exited", so check for both.
   */
  readonly status: string;
  readonly exitCode: number;
  /** How often Podman restarted it because of its restart policy. */
  readonly restartCount: number;
}

/** A secret mounted as the file /run/secrets/<target>. */
export interface SecretMount {
  readonly source: string;
  readonly target: string;
  readonly uid: number;
  readonly gid: number;
  /** File mode, e.g. 0o400. */
  readonly mode: number;
}

export interface HealthCheck {
  /** The command and its arguments. It is never passed to a shell. */
  readonly command: readonly string[];
  readonly intervalSeconds: number;
  readonly timeoutSeconds: number;
  readonly startPeriodSeconds: number;
  readonly retries: number;
}

/**
 * A container to create. It never gets extra privileges, Linux capabilities or published
 * ports: there is no field to ask for them.
 */
export interface ContainerSpec {
  readonly name: string;
  readonly image: string;
  /** The image's own command when left out. */
  readonly command?: readonly string[];
  /** Plain values only: they are visible in the container's details. Never a secret. */
  readonly env: Readonly<Record<string, string>>;
  readonly labels: Labels;
  /** "uid:gid" */
  readonly user: string;
  readonly network: string;
  readonly restartPolicy: "always" | "no";
  readonly secrets: readonly SecretMount[];
  readonly healthCheck?: HealthCheck;
}

export type HealthStatus = "healthy" | "unhealthy" | "starting" | "not-running";

interface Call {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly json?: unknown;
  /** Sent as it is. Used for secret values. */
  readonly raw?: string;
  /** For error messages: what we are doing, and to what. */
  readonly action: string;
  readonly resource: string;
  readonly timeoutMs?: number;
  /** Statuses other than 2xx that the caller handles itself. */
  readonly allow?: readonly number[];
}

interface Answer {
  readonly status: number;
  readonly body: Buffer;
}

const seconds = (value: number): number => value * 1_000_000_000; // Podman counts in nanoseconds

/**
 * A small client for Podman's REST API on a Unix socket. It never runs the podman command
 * or a shell. Names are always encoded into the path, and secret values are only ever in a
 * request body, never in a path, an error or a log.
 */
export class PodmanClient {
  readonly #socketPath: string | null;

  /** Without a socket path every call fails with DeployNotConfiguredError. */
  constructor(socketPath: string | null) {
    this.#socketPath = socketPath;
  }

  /** The server's version, e.g. "4.9.3". */
  async version(): Promise<string> {
    const call = { action: "read", resource: "its version" };
    const answer = await this.#call({ ...call, method: "GET", path: "/version" });
    const { Version: version } = this.#json<{ Version?: string }>(answer, call);
    if (!version) throw new PodmanError(call.action, call.resource, "unexpected answer");
    return version;
  }

  // Secrets

  /** Creates a secret. Fails if the name is taken. */
  async createSecret(name: string, value: string, labels: Labels): Promise<void> {
    await this.#storeSecret("create", name, value, labels);
  }

  /**
   * Replaces a secret's value and labels. Podman deletes the old secret and then stores the
   * new one, so a crash inside Podman can lose the value: the caller then stores it again.
   * Running containers keep the old value.
   */
  async replaceSecret(name: string, value: string, labels: Labels): Promise<void> {
    await this.#storeSecret("replace", name, value, labels);
  }

  async #storeSecret(
    action: "create" | "replace",
    name: string,
    value: string,
    labels: Labels,
  ): Promise<void> {
    await this.#call({
      method: "POST",
      path: "/secrets/create",
      query: {
        name,
        labels: JSON.stringify(labels),
        ...(action === "replace" ? { replace: "true" } : {}),
      },
      raw: value,
      action,
      resource: `secret ${name}`,
    });
  }

  /** The secret's name and labels, without its value. Null if it does not exist. */
  async inspectSecret(name: string): Promise<PodmanSecret | null> {
    const secret = await this.#secretDetails(name, false);
    if (!secret) return null;
    return {
      id: secret.ID,
      name: secret.Spec.Name,
      labels: secret.Spec.Labels ?? {},
      changedAt: newestDate(secret.CreatedAt, secret.UpdatedAt),
    };
  }

  /** The names of all secrets. Podman 4.9.3 leaves the labels out here: inspect each one. */
  async secretNames(): Promise<string[]> {
    const call = { action: "list", resource: "the secrets" };
    const answer = await this.#call({ ...call, method: "GET", path: "/secrets/json" });
    return this.#json<SecretJson[]>(answer, call).map((secret) => secret.Spec.Name);
  }

  /** The secret's value. Null if it does not exist. */
  async readSecretValue(name: string): Promise<string | null> {
    const secret = await this.#secretDetails(name, true);
    if (!secret) return null;
    if (!secret.SecretData) {
      throw new PodmanError("read", `secret ${name}`, "the answer holds no value");
    }
    return secret.SecretData;
  }

  async #secretDetails(name: string, withValue: boolean): Promise<SecretJson | null> {
    const call = { action: "read", resource: `secret ${name}` };
    const answer = await this.#call({
      ...call,
      method: "GET",
      path: `/secrets/${encodeURIComponent(name)}/json`,
      ...(withValue ? { query: { showsecret: "true" } } : {}),
      allow: [404],
    });
    if (answer.status === 404) return null;
    const secret = this.#json<SecretJson>(answer, call);
    // Podman also finds a secret by the start of its id. Only an exact match counts.
    return secret.Spec.Name === name || secret.ID === name ? secret : null;
  }

  /** Removes a secret by name or id. Does nothing if it does not exist. */
  async removeSecret(nameOrId: string): Promise<void> {
    await this.#call({
      method: "DELETE",
      path: `/secrets/${encodeURIComponent(nameOrId)}`,
      action: "remove",
      resource: `secret ${nameOrId}`,
      allow: [404],
    });
  }

  // Images and networks

  async imageExists(image: string): Promise<boolean> {
    return this.#exists(`/images/${encodeURIComponent(image)}/exists`, `image ${image}`);
  }

  async networkExists(name: string): Promise<boolean> {
    return this.#exists(`/networks/${encodeURIComponent(name)}/exists`, `network ${name}`);
  }

  async #exists(path: string, resource: string): Promise<boolean> {
    const call = { method: "GET", path, action: "look up", resource, allow: [404] } as const;
    return (await this.#call(call)).status !== 404;
  }

  /** Downloads an image. */
  async pullImage(image: string): Promise<void> {
    const call = { action: "pull", resource: `image ${image}` };
    const answer = await this.#call({
      ...call,
      method: "POST",
      path: "/images/pull",
      query: { reference: image, quiet: "true" },
      timeoutMs: PULL_TIMEOUT_MS,
    });
    // Podman can answer 200 and report the failure inside the body, one JSON text per line.
    const failed = answer.body
      .toString("utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .some((line) => Boolean(this.#parse<{ error?: string }>(line, call).error));
    if (failed) throw new PodmanError(call.action, call.resource, "the download failed");
  }

  // Containers

  /** The names of all containers, running or not. */
  async containerNames(): Promise<string[]> {
    const call = { action: "list", resource: "the containers" };
    const answer = await this.#call({
      ...call,
      method: "GET",
      path: "/containers/json",
      query: { all: "true" },
    });
    return this.#json<{ Names: string[] }[]>(answer, call).flatMap((container) => container.Names);
  }

  /** Creates a container without starting it, and returns its id. Fails if the name is taken. */
  async createContainer(spec: ContainerSpec): Promise<string> {
    const call = { action: "create", resource: `container ${spec.name}` };
    const answer = await this.#call({
      ...call,
      method: "POST",
      path: "/containers/create",
      json: containerJson(spec),
    });
    return this.#json<{ Id: string }>(answer, call).Id;
  }

  /** Starts a container. Does nothing if it is already running. */
  async startContainer(nameOrId: string): Promise<void> {
    await this.#containerAction(nameOrId, "start", {}, [304]);
  }

  /** Stops a container. Does nothing if it is not running or does not exist. */
  async stopContainer(nameOrId: string, graceSeconds = 10): Promise<void> {
    await this.#containerAction(
      nameOrId,
      "stop",
      { timeout: String(graceSeconds) },
      [304, 404],
      graceSeconds * 1000 + DEFAULT_TIMEOUT_MS,
    );
  }

  async #containerAction(
    nameOrId: string,
    action: "start" | "stop",
    query: Record<string, string>,
    allow: number[],
    timeoutMs?: number,
  ): Promise<void> {
    await this.#call({
      method: "POST",
      path: `/containers/${encodeURIComponent(nameOrId)}/${action}`,
      query,
      action,
      resource: `container ${nameOrId}`,
      allow,
      timeoutMs,
    });
  }

  /** Stops and removes a container and its unnamed volumes. Does nothing if it does not exist. */
  async removeContainer(nameOrId: string): Promise<void> {
    await this.#call({
      method: "DELETE",
      path: `/containers/${encodeURIComponent(nameOrId)}`,
      query: { force: "true", volumes: "true" },
      action: "remove",
      resource: `container ${nameOrId}`,
      allow: [404],
    });
  }

  /** A container's details. Null if it does not exist. */
  async inspectContainer(nameOrId: string): Promise<PodmanContainer | null> {
    const call = { action: "read", resource: `container ${nameOrId}` };
    const answer = await this.#call({
      ...call,
      method: "GET",
      path: `/containers/${encodeURIComponent(nameOrId)}/json`,
      allow: [404],
    });
    if (answer.status === 404) return null;
    const details = this.#json<ContainerJson>(answer, call);
    // Podman also finds a container by the start of its id. Only an exact match counts.
    if (details.Name !== nameOrId && details.Id !== nameOrId) return null;
    return {
      id: details.Id,
      name: details.Name,
      labels: details.Config.Labels ?? {},
      status: details.State.Status,
      exitCode: details.State.ExitCode,
      restartCount: details.RestartCount,
    };
  }

  /** Runs the container's health check now, and returns the result. */
  async checkHealth(nameOrId: string): Promise<HealthStatus> {
    const call = { action: "check the health of", resource: `container ${nameOrId}` };
    const answer = await this.#call({
      ...call,
      method: "GET",
      path: `/containers/${encodeURIComponent(nameOrId)}/healthcheck`,
      allow: [409],
    });
    if (answer.status === 409) return "not-running";
    const { Status: status } = this.#json<{ Status?: string }>(answer, call);
    return status === "healthy" || status === "starting" ? status : "unhealthy";
  }

  /** Waits until the container has stopped, and returns its exit code. */
  async waitForExit(nameOrId: string, timeoutMs: number): Promise<number> {
    const call = { action: "wait for", resource: `container ${nameOrId}` };
    const answer = await this.#call({
      ...call,
      method: "POST",
      path: `/containers/${encodeURIComponent(nameOrId)}/wait`,
      timeoutMs,
    });
    const code = Number(this.#json<unknown>(answer, call));
    if (!Number.isInteger(code)) {
      throw new PodmanError(call.action, call.resource, "unexpected answer");
    }
    return code;
  }

  /** The last lines a container wrote. */
  async containerLogs(nameOrId: string, lastLines = 200): Promise<string> {
    const answer = await this.#call({
      method: "GET",
      path: `/containers/${encodeURIComponent(nameOrId)}/logs`,
      query: { stdout: "true", stderr: "true", tail: String(lastLines) },
      action: "read the logs of",
      resource: `container ${nameOrId}`,
    });
    return joinLogFrames(answer.body);
  }

  // Requests

  #json<T>(answer: Answer, call: { action: string; resource: string }): T {
    return this.#parse<T>(answer.body.toString("utf8"), call);
  }

  #parse<T>(text: string, call: { action: string; resource: string }): T {
    try {
      return JSON.parse(text) as T;
    } catch {
      // The parser's own message quotes the text, which can hold a secret value.
      throw new PodmanError(call.action, call.resource, "the answer is not valid JSON");
    }
  }

  async #call(call: Call): Promise<Answer> {
    const answer = await this.#send(call);
    const ok = answer.status >= 200 && answer.status < 300;
    if (ok || call.allow?.includes(answer.status)) return answer;
    if (answer.status === 404) {
      throw new PodmanNotFoundError(call.action, call.resource, "it does not exist", 404);
    }
    throw new PodmanError(
      call.action,
      call.resource,
      `Podman answered with HTTP ${answer.status}`,
      answer.status,
    );
  }

  #send(call: Call): Promise<Answer> {
    const socketPath = this.#socketPath;
    if (socketPath === null) return Promise.reject(new DeployNotConfiguredError());

    const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const query = new URLSearchParams(call.query).toString();
    const body = call.raw ?? (call.json === undefined ? undefined : JSON.stringify(call.json));

    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(timeoutMs);
      const fail = (error: NodeJS.ErrnoException) => {
        if (signal.aborted) {
          const problem = `no answer after ${timeoutMs / 1000} seconds`;
          reject(new PodmanTimeoutError(call.action, call.resource, problem));
        } else {
          const problem = `cannot reach its socket (${error.code ?? "connection failed"})`;
          reject(new PodmanUnavailableError(call.action, call.resource, problem));
        }
      };

      const req = httpRequest(
        {
          socketPath,
          method: call.method,
          path: `${API}${call.path}${query ? `?${query}` : ""}`,
          headers: {
            Host: "podman",
            ...(body === undefined
              ? {}
              : {
                  "Content-Type":
                    call.raw === undefined ? "application/json" : "application/octet-stream",
                  "Content-Length": Buffer.byteLength(body),
                }),
          },
          agent: false,
          signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              reject(new PodmanError(call.action, call.resource, "the answer is too large"));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", fail);
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
          );
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  }
}

interface SecretJson {
  readonly ID: string;
  readonly CreatedAt?: string;
  readonly UpdatedAt?: string;
  readonly Spec: { readonly Name: string; readonly Labels?: Labels | null };
  readonly SecretData?: string;
}

interface ContainerJson {
  readonly Id: string;
  readonly Name: string;
  readonly RestartCount: number;
  readonly Config: { readonly Labels?: Labels | null };
  readonly State: { readonly Status: string; readonly ExitCode: number };
}

/** The container in the form Podman expects. */
function containerJson(spec: ContainerSpec): object {
  const health = spec.healthCheck;
  return {
    name: spec.name,
    image: spec.image,
    ...(spec.command ? { command: spec.command } : {}),
    env: spec.env,
    labels: spec.labels,
    user: spec.user,
    privileged: false,
    no_new_privileges: true,
    cap_drop: ["ALL"],
    restart_policy: spec.restartPolicy,
    netns: { nsmode: "bridge" },
    networks: { [spec.network]: {} },
    secrets: spec.secrets.map((secret) => ({
      Source: secret.source,
      Target: secret.target,
      UID: secret.uid,
      GID: secret.gid,
      Mode: secret.mode,
    })),
    // Read the same way on every version. The system journal is not always there.
    log_configuration: { driver: "k8s-file" },
    ...(health
      ? {
          healthconfig: {
            Test: ["CMD", ...health.command],
            Interval: seconds(health.intervalSeconds),
            Timeout: seconds(health.timeoutSeconds),
            StartPeriod: seconds(health.startPeriodSeconds),
            Retries: health.retries,
          },
        }
      : {}),
  };
}

/**
 * Joins the log frames Podman sends. Each has an 8-byte header: the stream (1 byte), three
 * zero bytes and the length of the text that follows (4 bytes).
 */
export function joinLogFrames(body: Buffer): string {
  const parts: Buffer[] = [];
  let at = 0;
  while (at + 8 <= body.length) {
    const end = at + 8 + body.readUInt32BE(at + 4);
    parts.push(body.subarray(at + 8, end));
    at = end;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The newest usable date, or null. Podman writes the year 1 for a date that is not set. */
function newestDate(...values: (string | undefined)[]): Date | null {
  const times = values.map((value) => Date.parse(value ?? "")).filter((time) => time > 0);
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}
