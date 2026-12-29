import type { IncomingMessage, ServerResponse } from "node:http";
import { Inject, Injectable, type NestMiddleware } from "@nestjs/common";
import { PLATFORM_CONFIG, type PlatformConfig } from "../config/config.js";

/** Methods that change something. GET, HEAD and OPTIONS are not checked. */
const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const ORIGIN_REFUSED = "The request did not come from the admin app";

/**
 * Refuses every state-changing request whose Origin header is not exactly
 * ADMIN_APP_ORIGIN, including requests with no Origin at all. Browsers always send Origin
 * on these methods, so a page on another site cannot make a signed-in browser change
 * anything. Applies to every route.
 */
@Injectable()
export class OriginCheckMiddleware implements NestMiddleware {
  constructor(@Inject(PLATFORM_CONFIG) private readonly config: PlatformConfig) {}

  use(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    if (
      !STATE_CHANGING.has(req.method ?? "") ||
      req.headers.origin === this.config.ADMIN_APP_ORIGIN
    ) {
      next();
      return;
    }
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ message: ORIGIN_REFUSED }));
  }
}
