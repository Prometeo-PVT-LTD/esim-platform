import { HttpException, HttpStatus } from "@nestjs/common";

/** The only thing a browser is ever told about a failed sign-in. */
export const SIGN_IN_FAILED = "Sign-in failed";

/**
 * Why a sign-in attempt failed. Kept for the audit log only; never sent to the browser.
 * - unknown_user, wrong_password, locked, disabled, invited: the password step
 * - wrong_code, mfa_token_invalid: the code step
 * - passkey_failed, passkey_counter_mismatch: the code step, done with a passkey
 */
export type SignInFailureReason =
  | "unknown_user"
  | "wrong_password"
  | "locked"
  | "disabled"
  | "invited"
  | "wrong_code"
  | "mfa_token_invalid"
  | "passkey_failed"
  | "passkey_counter_mismatch";

/** A failed attempt. The controller turns it into 401 with SIGN_IN_FAILED. */
export class SignInFailed extends Error {
  override readonly name = "SignInFailed";

  constructor(
    readonly reason: SignInFailureReason,
    /** The staff member it concerns, when one matched. */
    readonly userId: string | null,
    /** True when this attempt locked the account. */
    readonly lockedNow = false,
  ) {
    super(SIGN_IN_FAILED);
  }
}

/** Too many failed attempts from one client IP. The controller turns it into 429. */
export class SignInRateLimited extends Error {
  override readonly name = "SignInRateLimited";

  constructor() {
    super(SIGN_IN_FAILED);
  }
}

/** The HTTP error for any sign-in failure: the same body every time. */
export function signInHttpError(error: SignInFailed | SignInRateLimited): HttpException {
  return new HttpException(
    { message: SIGN_IN_FAILED },
    error instanceof SignInRateLimited ? HttpStatus.TOO_MANY_REQUESTS : HttpStatus.UNAUTHORIZED,
  );
}
