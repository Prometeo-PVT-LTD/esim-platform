import type { IncomingMessage } from "node:http";
import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { AccessTokens } from "./access-token.js";
import { ACCESS_COOKIE, readCookie } from "./cookies.js";
import { SessionService } from "./session.service.js";

export const NOT_SIGNED_IN = "Not signed in";

/** The signed-in staff member of a request. */
export interface StaffPrincipal {
  readonly userId: string;
  readonly sessionId: string;
}

const principals = new WeakMap<object, StaffPrincipal>();

/**
 * Lets a request through only for a signed-in staff member: a valid access token in the
 * cookie, and a session that is open and belongs to an active user (one small database
 * read). Disabling or locking a user therefore takes effect on their next request.
 * It checks who the caller is, not what they may do: permissions come with P0-A04.
 */
@Injectable()
export class StaffAuthGuard implements CanActivate {
  constructor(
    private readonly tokens: AccessTokens,
    private readonly sessions: SessionService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<IncomingMessage>();
    const token = readCookie(req, ACCESS_COOKIE);
    const claims = token ? this.tokens.verify(token, this.clock.now()) : null;
    if (!claims || !(await this.sessions.isActive(claims.sid, claims.sub))) {
      throw new UnauthorizedException({ message: NOT_SIGNED_IN });
    }
    principals.set(req, { userId: claims.sub, sessionId: claims.sid });
    return true;
  }
}

/** Controller parameter: the staff member let through by StaffAuthGuard. */
export const CurrentStaff = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const principal = principals.get(context.switchToHttp().getRequest<object>());
  if (!principal) throw new Error("CurrentStaff needs StaffAuthGuard on the route");
  return principal;
});
