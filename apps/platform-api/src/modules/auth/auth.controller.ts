import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { ApiBody, ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { z } from "zod";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { ZodBodyPipe } from "../../core/http/zod-body.pipe.js";
import { ACCESS_TOKEN_MINUTES, AccessTokens } from "./access-token.js";
import { requestContextOf } from "./auth-audit.js";
import { SignInFailed, SignInRateLimited, signInHttpError } from "./auth-errors.js";
import { findProfile } from "./auth.repository.js";
import {
  errorResponseSchema,
  mfaTokenResponseSchema,
  openApi,
  profileResponseSchema,
  signedInResponseSchema,
  signInBodySchema,
  signInCodeBodySchema,
} from "./auth.schemas.js";
import {
  ACCESS_COOKIE,
  clearAuthCookies,
  type CookieOptions,
  REFRESH_COOKIE,
  readCookie,
  setAuthCookies,
} from "./cookies.js";
import { type IssuedSession, SessionService } from "./session.service.js";
import { SignInService } from "./sign-in.service.js";
import {
  CurrentStaff,
  NOT_SIGNED_IN,
  StaffAuthGuard,
  type StaffPrincipal,
} from "./staff-auth.guard.js";

const FAILED = {
  description: 'Any failure: always the same body, {"message":"Sign-in failed"}',
  schema: openApi(errorResponseSchema),
};
const LIMITED = {
  description: "Too many failed attempts from this address in 15 minutes (same body)",
  schema: openApi(errorResponseSchema),
};
const NOT_SIGNED_IN_RESPONSE = {
  status: 401,
  description: 'No valid session: {"message":"Not signed in"}',
  schema: openApi(errorResponseSchema),
};
const COOKIES =
  "Sets the platform_access (15 minutes) and platform_refresh cookies: HttpOnly, SameSite=Strict, Path=/, Secure except in development.";

/** Turns a sign-in failure into its generic HTTP error; anything else is passed on. */
function asHttpError(error: unknown): unknown {
  return error instanceof SignInFailed || error instanceof SignInRateLimited
    ? signInHttpError(error)
    : error;
}

@ApiTags("auth")
@Controller("auth")
export class AuthController {
  readonly #cookies: CookieOptions;

  constructor(
    private readonly signIn: SignInService,
    private readonly sessions: SessionService,
    private readonly tokens: AccessTokens,
    private readonly clientIp: ClientIpResolver,
    private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PLATFORM_CONFIG) config: PlatformConfig,
  ) {
    this.#cookies = { secure: config.APP_ENV !== "development" };
  }

  @Post("sign-in")
  @HttpCode(200)
  @ApiOperation({
    summary: "Step 1: username and password",
    description: "Returns a token for the 2FA code step, valid for 5 minutes.",
  })
  @ApiBody({ schema: openApi(signInBodySchema) })
  @ApiResponse({ status: 200, schema: openApi(mfaTokenResponseSchema) })
  @ApiResponse({ status: 401, ...FAILED })
  @ApiResponse({ status: 429, ...LIMITED })
  async checkPassword(
    @Body(new ZodBodyPipe(signInBodySchema)) body: z.infer<typeof signInBodySchema>,
    @Req() req: IncomingMessage,
  ) {
    try {
      return await this.signIn.checkPassword(
        body.username,
        body.password,
        requestContextOf(req, this.clientIp),
      );
    } catch (error) {
      throw asHttpError(error);
    }
  }

  @Post("sign-in/code")
  @HttpCode(200)
  @ApiOperation({
    summary: "Step 2: the 2FA code",
    description: `A wrong code counts toward the account lock but leaves the token usable. A correct code uses it up and opens a session. ${COOKIES}`,
  })
  @ApiBody({ schema: openApi(signInCodeBodySchema) })
  @ApiResponse({ status: 200, schema: openApi(signedInResponseSchema) })
  @ApiResponse({ status: 401, ...FAILED })
  @ApiResponse({ status: 429, ...LIMITED })
  async checkCode(
    @Body(new ZodBodyPipe(signInCodeBodySchema)) body: z.infer<typeof signInCodeBodySchema>,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ) {
    try {
      const { user, session } = await this.signIn.checkCode(
        body.mfaToken,
        body.code,
        requestContextOf(req, this.clientIp),
      );
      this.#setCookies(res, session);
      return { user };
    } catch (error) {
      throw asHttpError(error);
    }
  }

  @Post("refresh")
  @HttpCode(204)
  @ApiCookieAuth(REFRESH_COOKIE)
  @ApiOperation({
    summary: "New access token, and the refresh token replaced",
    description: `Uses the platform_refresh cookie. An old (already replaced) refresh token ends the whole session. ${COOKIES}`,
  })
  @ApiResponse({ status: 204, description: "Both cookies replaced" })
  @ApiResponse(NOT_SIGNED_IN_RESPONSE)
  async refresh(@Req() req: IncomingMessage, @Res({ passthrough: true }) res: ServerResponse) {
    const token = readCookie(req, REFRESH_COOKIE);
    const result = token
      ? await this.sessions.refresh(token, requestContextOf(req, this.clientIp))
      : null;
    if (!result?.ok) {
      clearAuthCookies(res, this.#cookies);
      throw new UnauthorizedException({ message: NOT_SIGNED_IN });
    }
    this.#setCookies(res, result.session);
  }

  @Post("sign-out")
  @HttpCode(204)
  @ApiCookieAuth(REFRESH_COOKIE)
  @ApiOperation({
    summary: "End the session",
    description:
      "Revokes the session of the cookies sent, even if the access token has expired, and deletes both cookies. Always 204.",
  })
  @ApiResponse({ status: 204, description: "Signed out" })
  async signOut(@Req() req: IncomingMessage, @Res({ passthrough: true }) res: ServerResponse) {
    const refresh = readCookie(req, REFRESH_COOKIE);
    const access = readCookie(req, ACCESS_COOKIE);
    const sessionId =
      (refresh ? await this.sessions.sessionOfRefreshToken(refresh) : null) ??
      (access ? this.tokens.verify(access, this.clock.now())?.sid : null) ??
      null;
    if (sessionId) {
      await this.sessions.end(sessionId, requestContextOf(req, this.clientIp), {
        action: "auth.signed_out",
      });
    }
    clearAuthCookies(res, this.#cookies);
  }

  @Get("me")
  @UseGuards(StaffAuthGuard)
  @ApiCookieAuth(ACCESS_COOKIE)
  @ApiOperation({
    summary: "The signed-in staff member",
    description:
      "With the permission codes of their role, so the admin app can hide what they cannot do. The API still checks every action itself.",
  })
  @ApiResponse({ status: 200, schema: openApi(profileResponseSchema) })
  @ApiResponse(NOT_SIGNED_IN_RESPONSE)
  async me(@CurrentStaff() staff: StaffPrincipal) {
    const profile = await findProfile(this.prisma, staff.userId);
    if (!profile) throw new UnauthorizedException({ message: NOT_SIGNED_IN });
    return profile;
  }

  #setCookies(res: ServerResponse, session: IssuedSession): void {
    const now = this.clock.now();
    setAuthCookies(
      res,
      {
        accessToken: this.tokens.sign({ sub: session.userId, sid: session.sessionId }, now),
        accessMaxAge: ACCESS_TOKEN_MINUTES * 60,
        refreshToken: session.refreshToken,
        refreshMaxAge: (session.expiresAt.getTime() - now.getTime()) / 1000,
      },
      this.#cookies,
    );
  }
}
