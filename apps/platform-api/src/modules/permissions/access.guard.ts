import type { IncomingMessage } from "node:http";
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  type Type,
  UnauthorizedException,
} from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { AccessTokens } from "../auth/access-token.js";
import { authEvent, requestContextOf } from "../auth/auth-audit.js";
import { ACCESS_COOKIE, readCookie } from "../auth/cookies.js";
import { NOT_SIGNED_IN, setCurrentStaff } from "../auth/current-staff.js";
import { SessionService } from "../auth/session.service.js";
import { forbidden, mfaRequired } from "./access-errors.js";
import { routeAccessOf } from "./access.decorators.js";
import { authorize } from "./authorize.js";
import { routePathOf } from "./route-declarations.js";

/**
 * Runs before every route (registered globally). Default deny:
 * 1. A route that declares no access is refused.
 * 2. @Public(): let through.
 * 3. Otherwise a valid access token and one database read: the session is open, the user
 *    is active, and the role's permission codes as they are now. Fails with 401.
 * 4. @SignedIn(): let through.
 * 5. @RequirePermission(code): the role must hold it (403 forbidden, audited as
 *    permission.denied), and an action marked MFA needs a fresh 2FA code (403 mfa_required).
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly tokens: AccessTokens,
    private readonly sessions: SessionService,
    private readonly audit: AuditWriter,
    private readonly clientIp: ClientIpResolver,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") throw forbidden();
    const access = routeAccessOf(context.getHandler());
    if (!access) throw forbidden();
    if (access.kind === "public") return true;

    const req = context.switchToHttp().getRequest<IncomingMessage>();
    const token = readCookie(req, ACCESS_COOKIE);
    const now = this.clock.now();
    const claims = token ? this.tokens.verify(token, now) : null;
    const staff = claims ? await this.sessions.findActiveStaff(claims.sid, claims.sub) : null;
    if (!claims || !staff) throw new UnauthorizedException({ message: NOT_SIGNED_IN });

    const permissions = new Set(staff.permissions);
    setCurrentStaff(req, {
      userId: claims.sub,
      sessionId: claims.sid,
      role: staff.role,
      permissions,
      mfaVerifiedAt: staff.mfaVerifiedAt,
    });
    if (access.kind === "signed_in") return true;

    const decision = authorize(permissions, access.code, staff.mfaVerifiedAt, now);
    if (decision === "allowed") return true;
    if (decision === "mfa_required") throw mfaRequired();

    await this.audit.appendAlone(
      authEvent(
        "permission.denied",
        { type: "staff", userId: claims.sub },
        requestContextOf(req, this.clientIp),
        {
          permission: access.code,
          method: req.method ?? "",
          route: routePathOf(context.getClass<Type>(), context.getHandler()),
        },
      ),
    );
    throw forbidden();
  }
}
