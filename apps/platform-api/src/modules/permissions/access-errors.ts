import { ForbiddenException } from "@nestjs/common";
import { errorBody } from "../../core/http/error-body.js";

/** The same message for every refusal, so it does not say why. */
export const ACCESS_DENIED = "You do not have access to this";
export const MFA_REQUIRED = "Confirm this action with a 2FA code first";

/** 403 { error: { code: "forbidden" } }: no permission, or outside the office IP list. */
export function forbidden(): ForbiddenException {
  return new ForbiddenException(errorBody("forbidden", ACCESS_DENIED));
}

/** 403 { error: { code: "mfa_required" } }: the permission is held, the 2FA code is not fresh. */
export function mfaRequired(): ForbiddenException {
  return new ForbiddenException(errorBody("mfa_required", MFA_REQUIRED));
}
