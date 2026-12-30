import {
  INTERNAL_API_PREFIX,
  INTERNAL_API_ROUTES,
  INTERNAL_API_SCHEMAS,
  type InternalApiRouteName,
  REQUEST_ID_HEADER,
  SERVICE_KEY_SCHEME,
} from "@esim-platform/contracts";
import type { z } from "zod";
import { containerName, TENANT_API_PORT } from "../../deploy/tenant-services.js";
import type { TenantSecrets } from "../../secrets/podman-secret-store.js";
import { secretName } from "../../secrets/secret-names.js";
import type { TenantRef } from "../../secrets/tenant-ref.js";

const TIMEOUT_MS = 10_000;
/** 32 bytes as base64url: the contract's SERVICE_KEY_FORMAT. */
const SERVICE_KEY = /^[A-Za-z0-9_-]{43}$/;

/** The routes without a value in the path. */
export type TenantRoute = Exclude<InternalApiRouteName, "supportSessionEnd">;
type Schemas<R extends TenantRoute> = (typeof INTERNAL_API_SCHEMAS)[R];
/** What a route is sent; null when it has no body. */
export type TenantRequest<R extends TenantRoute> = Schemas<R>["request"] extends z.ZodType
  ? z.input<Schemas<R>["request"]>
  : null;
export type TenantResponse<R extends TenantRoute> = z.output<Schemas<R>["response"]>;

export type TenantApiProblem =
  /** No connection, or it broke. */
  | "tenant_unreachable"
  /** No full answer in time, or the caller gave up. */
  | "tenant_timeout"
  /** HTTP 5xx. */
  | "tenant_failed"
  /** Any other status than the contract's, such as 401, 409 or 422. */
  | "tenant_refused"
  /** The answer is not what the contract says. */
  | "tenant_bad_answer"
  /** Our own request is not what the contract says. It was not sent. */
  | "bad_request"
  /** The stored service key does not have the contract's format. Nothing was sent. */
  | "bad_service_key";

const MAY_PASS: readonly TenantApiProblem[] = [
  "tenant_unreachable",
  "tenant_timeout",
  "tenant_failed",
];

/**
 * A call to a tenant that did not work. Safe to log: it holds the problem, the route and the
 * status only, never the key, a header, a body or the original error.
 */
export class TenantApiError extends Error {
  override readonly name = "TenantApiError";

  constructor(
    /** Also what errorCode() gives. */
    readonly code: TenantApiProblem,
    readonly route: TenantRoute,
    readonly status: number | null = null,
  ) {
    super(`Tenant call ${route}: ${code}${status === null ? "" : ` (HTTP ${status})`}`);
  }

  /** Whether the same call may work later without anybody fixing something. */
  get mayPass(): boolean {
    return MAY_PASS.includes(this.code);
  }
}

export interface CallOptions {
  /** Sent as X-Request-Id. The tenant writes it to its audit log. */
  readonly requestId: string;
  /** Gives up the call earlier. */
  readonly signal?: AbortSignal;
}

/** http://strata-<slug>-api:5100: the container's name on the tenant network. */
export function tenantApiAddress(tenant: TenantRef): string {
  return `http://${containerName(tenant, "api")}:${TENANT_API_PORT}`;
}

/**
 * Calls a tenant's /internal/v1 API with that tenant's own service key. For the worker only:
 * the API may not read tenant secrets. Requests and answers are checked against the shared
 * contract. It logs nothing.
 */
export class TenantApiClient {
  constructor(
    private readonly secrets: TenantSecrets,
    /** Tests use a server on this machine. */
    private readonly addressOf: (tenant: TenantRef) => string = tenantApiAddress,
    private readonly timeoutMs: number = TIMEOUT_MS,
  ) {}

  /**
   * Throws a TenantApiError. When the key cannot be read, the error of the secrets module or
   * Podman is passed on.
   */
  async call<R extends TenantRoute>(
    tenant: TenantRef,
    route: R,
    request: TenantRequest<R>,
    { requestId, signal }: CallOptions,
  ): Promise<TenantResponse<R>> {
    const { method, path } = INTERNAL_API_ROUTES[route];
    const schemas = INTERNAL_API_SCHEMAS[route];
    const body = schemas.request?.safeParse(request);
    if (body?.success === false) throw new TenantApiError("bad_request", route);

    const name = secretName(tenant, "service-key");
    const key = await this.secrets.forTenant(tenant).get(name);
    if (!SERVICE_KEY.test(key)) throw new TenantApiError("bad_service_key", route);

    const { status, text } = await this.#send(
      route,
      `${this.addressOf(tenant)}${INTERNAL_API_PREFIX}${path}`,
      {
        method,
        headers: {
          authorization: `${SERVICE_KEY_SCHEME} ${key}`,
          [REQUEST_ID_HEADER]: requestId,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body.data) }),
        // A redirect could take the key somewhere else.
        redirect: "manual",
      },
      signal,
    );
    if (status >= 500) throw new TenantApiError("tenant_failed", route, status);
    if (status !== schemas.successStatus) throw new TenantApiError("tenant_refused", route, status);

    const answer = schemas.response.safeParse(parseJson(text));
    if (!answer.success) throw new TenantApiError("tenant_bad_answer", route, status);
    return answer.data as TenantResponse<R>;
  }

  /** The time limit covers the whole call, reading the answer included. */
  async #send(route: TenantRoute, url: string, init: RequestInit, signal?: AbortSignal) {
    const time = AbortSignal.timeout(this.timeoutMs);
    const stop = signal ? AbortSignal.any([time, signal]) : time;
    try {
      const response = await fetch(url, { ...init, signal: stop });
      return { status: response.status, text: await response.text() };
    } catch {
      // The original error is dropped: its text can quote the request.
      throw new TenantApiError(stop.aborted ? "tenant_timeout" : "tenant_unreachable", route);
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
