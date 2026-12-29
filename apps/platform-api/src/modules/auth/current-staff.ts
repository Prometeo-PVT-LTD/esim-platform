import { createParamDecorator, type ExecutionContext } from "@nestjs/common";

export const NOT_SIGNED_IN = "Not signed in";

/** The signed-in staff member of a request, as the access guard found them. */
export interface StaffPrincipal {
  readonly userId: string;
  readonly sessionId: string;
  readonly role: string;
  /** The role's permission codes, read from the database for this request. */
  readonly permissions: ReadonlySet<string>;
  /** When this session last confirmed a 2FA code with POST /auth/mfa; null if never. */
  readonly mfaVerifiedAt: Date | null;
}

const principals = new WeakMap<object, StaffPrincipal>();

/** Called by the access guard once the session check has passed. */
export function setCurrentStaff(req: object, principal: StaffPrincipal): void {
  principals.set(req, principal);
}

/** Controller parameter: the signed-in staff member. The route must not be @Public(). */
export const CurrentStaff = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const principal = principals.get(context.switchToHttp().getRequest<object>());
  if (!principal) throw new Error("CurrentStaff needs a signed-in route, not @Public()");
  return principal;
});
