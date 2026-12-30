import type { IncomingMessage } from "node:http";
import type { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { requestIdOf } from "../../core/request-id.js";
import type { AuditDetails } from "../audit/redact-details.js";
import type { AuditActor, AuditEventInput } from "../audit/audit-writer.js";

/** The audit actions of this module. */
export type AuthAuditAction =
  | "auth.sign_in.succeeded"
  | "auth.sign_in.failed"
  | "auth.mfa.failed"
  | "auth.mfa.verified"
  | "auth.locked"
  | "auth.rate_limited"
  | "auth.ip_denied"
  | "auth.session.revoked"
  | "auth.signed_out"
  | "auth.owner.created"
  | "auth.owner.link_renewed"
  | "auth.setup.completed"
  | "auth.passkey.added"
  | "auth.passkey.removed"
  | "auth.passkey.failed"
  | "auth.passkey.counter_mismatch"
  | "auth.password.changed"
  | "auth.password.change_failed"
  | "auth.2fa.reset"
  /** Written by the access guard: the role lacks the permission a route needs. */
  | "permission.denied";

/** The request an auth event came from: its id (X-Request-Id), client IP and user agent. */
export interface AuthRequestContext {
  readonly requestId: string;
  readonly ip: string;
  readonly userAgent?: string | undefined;
}

const USER_AGENT_MAX = 512;

export function requestContextOf(
  req: IncomingMessage,
  clientIp: ClientIpResolver,
): AuthRequestContext {
  return {
    requestId: requestIdOf(req),
    ip: clientIp.of(req),
    userAgent: req.headers["user-agent"],
  };
}

/** Staff when a staff member is known; otherwise unknown (platform_user_id stays empty). */
export function staffOrUnknown(userId: string | null): AuditActor {
  return userId ? { type: "staff", userId } : { type: "unknown" };
}

/**
 * An auth event caused by a request. `ip` and `userAgent` are always in the details. Never
 * pass what the person typed (username, password, code) or any token.
 */
export function authEvent(
  action: AuthAuditAction,
  actor: AuditActor,
  context: AuthRequestContext,
  details: AuditDetails = {},
): AuditEventInput {
  return requestEvent(action, actor, context, details);
}

/** Any module's event caused by a request, with `ip` and `userAgent` as auth events have. */
export function requestEvent(
  action: string,
  actor: AuditActor,
  context: AuthRequestContext,
  details: AuditDetails = {},
): AuditEventInput {
  return {
    actor,
    tenantId: null,
    action,
    requestId: context.requestId,
    details: {
      ...details,
      ip: context.ip,
      userAgent: context.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
    },
  };
}

/** An auth event from the create-owner command: no request, done by the system. */
export function commandEvent(action: AuthAuditAction, details: AuditDetails): AuditEventInput {
  return { actor: { type: "system" }, tenantId: null, action, requestId: null, details };
}
