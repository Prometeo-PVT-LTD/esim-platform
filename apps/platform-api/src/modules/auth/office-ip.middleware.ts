import type { IncomingMessage, ServerResponse } from "node:http";
import { Inject, Injectable, type NestMiddleware } from "@nestjs/common";
import { CLOCK, type Clock } from "../../core/clock.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { errorBody } from "../../core/http/error-body.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { ACCESS_DENIED } from "../permissions/access-errors.js";
import { authEvent, requestContextOf } from "./auth-audit.js";
import { IpDeniedMemory, OfficeIpList } from "./office-ip.js";

/** The only route open to every address: the admin app's and the container's health check. */
function isHealthCheck(req: IncomingMessage): boolean {
  if (req.method !== "GET") return false;
  const url = (req as { originalUrl?: string }).originalUrl ?? req.url ?? "";
  const path = url.split("?")[0];
  return path === "/health" || path === "/health/";
}

/**
 * The admin app is limited to the office IP (ADMIN_ALLOWED_IPS). Runs before everything
 * else on every path, public routes and unknown paths included, except GET /health. The
 * client IP is A01's (X-Forwarded-For only from TRUSTED_PROXIES). Outside the list: 403
 * with the same body as a missing permission, and auth.ip_denied at most once per IP per
 * 15 minutes. The path is not recorded: it can hold a setup link's token.
 */
@Injectable()
export class OfficeIpMiddleware implements NestMiddleware {
  constructor(
    private readonly list: OfficeIpList,
    private readonly memory: IpDeniedMemory,
    private readonly clientIp: ClientIpResolver,
    private readonly audit: AuditWriter,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async use(req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> {
    if (!this.list.enabled || isHealthCheck(req)) {
      next();
      return;
    }
    const context = requestContextOf(req, this.clientIp);
    if (this.list.allows(context.ip)) {
      next();
      return;
    }
    if (this.memory.shouldAudit(context.ip, this.clock.now())) {
      await this.audit.appendAlone(
        authEvent("auth.ip_denied", { type: "unknown" }, context, { method: req.method ?? "" }),
      );
    }
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(errorBody("forbidden", ACCESS_DENIED)));
  }
}
