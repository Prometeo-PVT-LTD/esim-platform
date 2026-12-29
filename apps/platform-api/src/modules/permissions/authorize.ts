import { PERMISSIONS, type PermissionCode } from "./permission-codes.js";

/** How long a 2FA code confirmed with POST /auth/mfa covers the actions marked MFA. */
export const MFA_FRESH_MINUTES = 5;

/** Until when a confirmation made at `mfaVerifiedAt` still counts; null if it no longer does. */
export function mfaVerifiedUntil(mfaVerifiedAt: Date | null, now: Date): Date | null {
  if (!mfaVerifiedAt || mfaVerifiedAt.getTime() > now.getTime()) return null;
  const until = new Date(mfaVerifiedAt.getTime() + MFA_FRESH_MINUTES * 60_000);
  return until.getTime() >= now.getTime() ? until : null;
}

/**
 * - allowed: go ahead
 * - forbidden: the role does not hold the permission
 * - mfa_required: it does, but the action needs a 2FA code confirmed in the last 5 minutes
 */
export type AccessDecision = "allowed" | "forbidden" | "mfa_required";

const MFA_CODES: ReadonlySet<string> = new Set(
  PERMISSIONS.filter((p) => p.requiresMfa).map((p) => p.code),
);

/** True for the permissions whose actions need an extra 2FA prompt. */
export function requiresMfa(code: string): boolean {
  return MFA_CODES.has(code);
}

/**
 * The one policy check behind every route that needs a permission. `held` comes from the
 * database on each request; `mfaVerifiedAt` is when the session last confirmed a 2FA code.
 */
export function authorize(
  held: ReadonlySet<string>,
  required: PermissionCode,
  mfaVerifiedAt: Date | null,
  now: Date,
): AccessDecision {
  if (!held.has(required)) return "forbidden";
  if (!requiresMfa(required)) return "allowed";
  return mfaVerifiedUntil(mfaVerifiedAt, now) ? "allowed" : "mfa_required";
}
