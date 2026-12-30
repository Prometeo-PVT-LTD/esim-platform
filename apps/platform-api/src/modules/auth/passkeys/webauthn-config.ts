import { Inject, Injectable } from "@nestjs/common";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../../core/config/config.js";

/** The name a browser shows when it asks to create or use a passkey. */
export const RP_NAME = "eSIM Platform";

/** How long a passkey ceremony may take: the browser's timeout and the challenge's life. */
export const PASSKEY_CHALLENGE_MINUTES = 5;

/**
 * Where passkeys belong: the admin app. The RP ID is the host of ADMIN_APP_ORIGIN (no port),
 * and a response is accepted only from exactly ADMIN_APP_ORIGIN.
 */
@Injectable()
export class WebAuthnConfig {
  readonly rpId: string;
  readonly origin: string;

  constructor(@Inject(PLATFORM_CONFIG) config: PlatformConfig) {
    this.origin = config.ADMIN_APP_ORIGIN;
    this.rpId = new URL(config.ADMIN_APP_ORIGIN).hostname;
  }
}
