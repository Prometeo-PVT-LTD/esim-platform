import { applyDecorators } from "@nestjs/common";
import { ApiCookieAuth, ApiExtension, ApiResponse } from "@nestjs/swagger";
import { standardErrorSchema } from "../../core/http/error-body.js";
import { errorResponseSchema, openApi } from "../auth/auth.schemas.js";
import { ACCESS_COOKIE } from "../auth/cookies.js";
import { requiresMfa } from "./authorize.js";
import type { PermissionCode } from "./permission-codes.js";

/**
 * Who may call a route. Every route declares exactly one, with @Public(), @SignedIn() or
 * @RequirePermission(code); a route without one is refused, and the API does not start.
 */
export type RouteAccess =
  | { readonly kind: "public" }
  | { readonly kind: "signed_in" }
  | { readonly kind: "permission"; readonly code: PermissionCode };

const ROUTE_ACCESS = "platform:route-access";

/** The declaration of a route handler, if it has one. */
export function routeAccessOf(handler: object): RouteAccess | undefined {
  return Reflect.getMetadata(ROUTE_ACCESS, handler) as RouteAccess | undefined;
}

function declareAccess(access: RouteAccess): MethodDecorator {
  return (_target, key, descriptor) => {
    const handler = descriptor.value as object;
    if (Reflect.hasOwnMetadata(ROUTE_ACCESS, handler)) {
      throw new Error(`${String(key)}: a route declares its access only once`);
    }
    Reflect.defineMetadata(ROUTE_ACCESS, access, handler);
  };
}

const NOT_SIGNED_IN_RESPONSE = ApiResponse({
  status: 401,
  description: 'No valid session: {"message":"Not signed in"}',
  schema: openApi(errorResponseSchema),
});

/** Anyone may call it, signed in or not. The office IP check still applies. */
export function Public(): MethodDecorator {
  return applyDecorators(declareAccess({ kind: "public" }), ApiExtension("x-access", "public"));
}

/** Any signed-in staff member, whatever their role. */
export function SignedIn(): MethodDecorator {
  return applyDecorators(
    declareAccess({ kind: "signed_in" }),
    ApiCookieAuth(ACCESS_COOKIE),
    ApiExtension("x-access", "signed-in"),
    NOT_SIGNED_IN_RESPONSE,
  );
}

/** A signed-in staff member whose role holds this permission. */
export function RequirePermission(code: PermissionCode): MethodDecorator {
  const mfa = requiresMfa(code);
  const description = mfa
    ? `Needs the permission ${code} (MFA). Without it: {"error":{"code":"forbidden"}}. It also needs a 2FA code confirmed in the last 5 minutes; without one: {"error":{"code":"mfa_required"}}`
    : `Needs the permission ${code}. Without it: {"error":{"code":"forbidden"}}`;
  return applyDecorators(
    declareAccess({ kind: "permission", code }),
    ApiCookieAuth(ACCESS_COOKIE),
    ApiExtension("x-permission", code),
    ApiExtension("x-requires-mfa", mfa),
    NOT_SIGNED_IN_RESPONSE,
    ApiResponse({ status: 403, description, schema: openApi(standardErrorSchema) }),
  );
}
