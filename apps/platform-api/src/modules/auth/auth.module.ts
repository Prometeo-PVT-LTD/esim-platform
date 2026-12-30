import { AccountController } from "./account.controller.js";
import { AccountService } from "./account.service.js";
import { PendingTotpStore } from "./pending-totp-store.js";
import { type MiddlewareConsumer, Module, type NestModule, RequestMethod } from "@nestjs/common";
import { CLOCK, systemClock } from "../../core/clock.js";
import { Encryption } from "../../core/crypto/encryption.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { OriginCheckMiddleware } from "../../core/http/origin-check.middleware.js";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { SECRET_STORE, type SecretStore } from "../../core/secrets/secret-store.js";
import { AuditModule } from "../audit/audit.module.js";
import { AccessTokens } from "./access-token.js";
import { AuthController } from "./auth.controller.js";
import { AuthRepository } from "./auth.repository.js";
import { IpRateLimit } from "./ip-rate-limit.js";
import { MfaTokenStore } from "./mfa-token-store.js";
import { IpDeniedMemory, OfficeIpList } from "./office-ip.js";
import { OfficeIpMiddleware } from "./office-ip.middleware.js";
import { SessionService } from "./session.service.js";
import { SessionsController } from "./sessions.controller.js";
import { SetupController } from "./setup.controller.js";
import { SetupService } from "./setup.service.js";
import { FailedAttempts } from "./failed-attempts.js";
import { SignInService } from "./sign-in.service.js";
import { StepUpService } from "./step-up.service.js";
import { PasskeyChallengeStore } from "./passkeys/passkey-challenge-store.js";
import { PasskeyRepository } from "./passkeys/passkey.repository.js";
import { PasskeysController } from "./passkeys/passkeys.controller.js";
import { PasskeysService } from "./passkeys/passkeys.service.js";
import { WebAuthnConfig } from "./passkeys/webauthn-config.js";

/** Staff sign-in (see README.md). */
@Module({
  imports: [AuditModule],
  controllers: [
    AuthController,
    SessionsController,
    SetupController,
    PasskeysController,
    AccountController,
  ],
  providers: [
    { provide: CLOCK, useValue: systemClock },
    {
      provide: Encryption,
      inject: [SECRET_STORE],
      useFactory: async (secrets: SecretStore) =>
        Encryption.fromBase64(await secrets.get("ENCRYPTION_KEY")),
    },
    {
      provide: AccessTokens,
      inject: [SECRET_STORE],
      useFactory: async (secrets: SecretStore) =>
        new AccessTokens(await secrets.get("STAFF_JWT_SIGNING_KEY")),
    },
    ClientIpResolver,
    {
      provide: OfficeIpList,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) => new OfficeIpList(config),
    },
    { provide: IpDeniedMemory, useFactory: () => new IpDeniedMemory() },
    OfficeIpMiddleware,
    AuthRepository,
    MfaTokenStore,
    IpRateLimit,
    SessionService,
    FailedAttempts,
    SignInService,
    StepUpService,
    SetupService,
    WebAuthnConfig,
    PasskeyChallengeStore,
    PasskeyRepository,
    PasskeysService,
    PendingTotpStore,
    AccountService,
  ],
  exports: [
    SessionService,
    AccessTokens,
    CLOCK,
    AuthRepository,
    MfaTokenStore,
    PasskeyChallengeStore,
  ],
})
export class AuthModule implements NestModule {
  /**
   * On every path of the API, not only /auth, in this order: the office IP check (except
   * GET /health), then the Origin check.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(OfficeIpMiddleware, OriginCheckMiddleware)
      .forRoutes({ path: "*path", method: RequestMethod.ALL });
  }
}
