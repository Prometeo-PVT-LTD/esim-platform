import type { IncomingMessage } from "node:http";
import type { BlockList } from "node:net";
import { Inject, Injectable } from "@nestjs/common";
import { PLATFORM_CONFIG, type PlatformConfig } from "../config/config.js";
import { clientIp, trustedProxyList } from "./client-ip.js";

/** The client IP of a request, with TRUSTED_PROXIES read once at startup. */
@Injectable()
export class ClientIpResolver {
  readonly #trusted: BlockList;

  constructor(@Inject(PLATFORM_CONFIG) config: PlatformConfig) {
    this.#trusted = trustedProxyList(config.TRUSTED_PROXIES);
  }

  of(req: IncomingMessage): string {
    return clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], this.#trusted);
  }
}
