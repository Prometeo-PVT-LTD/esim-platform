import type { IncomingMessage } from "node:http";
import { Body, Controller, Get, HttpCode, Param, Post, Req } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { z } from "zod";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { ZodBodyPipe } from "../../core/http/zod-body.pipe.js";
import { requestContextOf } from "./auth-audit.js";
import {
  errorResponseSchema,
  openApi,
  setupCodeBodySchema,
  setupInfoResponseSchema,
  setupPasswordBodySchema,
  setupPasswordResponseSchema,
} from "./auth.schemas.js";
import { Public } from "../permissions/access.decorators.js";
import { SETUP_MESSAGES, SetupService } from "./setup.service.js";

const ERROR = { schema: openApi(errorResponseSchema) };
const TOKEN = {
  name: "token",
  description: "The token from the setup link (<admin app>/setup/<token>)",
};
const LINK_INVALID = {
  status: 404,
  description: `Unknown, expired, revoked or already used: {"message":"${SETUP_MESSAGES.linkInvalid}"}`,
  ...ERROR,
};

@ApiTags("auth")
@Controller("auth/setup")
export class SetupController {
  constructor(
    private readonly setup: SetupService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Get(":token")
  @Public()
  @ApiOperation({
    summary: "Setup link: who it is for and which step is next",
    description: "For a staff member who is still invited. The link works for 24 hours.",
  })
  @ApiParam(TOKEN)
  @ApiResponse({ status: 200, schema: openApi(setupInfoResponseSchema) })
  @ApiResponse(LINK_INVALID)
  describe(@Param("token") token: string) {
    return this.setup.describe(token);
  }

  @Post(":token/password")
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: "Setup step 1: set the password (12 to 128 characters)",
    description:
      "Works only while no password is set. Returns the new 2FA secret as an otpauth:// address, this one time only; if it is lost, the owner's link is renewed with create-owner --renew-link.",
  })
  @ApiParam(TOKEN)
  @ApiBody({ schema: openApi(setupPasswordBodySchema) })
  @ApiResponse({ status: 200, schema: openApi(setupPasswordResponseSchema) })
  @ApiResponse({ status: 400, description: "The password breaks the length rules", ...ERROR })
  @ApiResponse(LINK_INVALID)
  @ApiResponse({ status: 409, description: "The password is already set", ...ERROR })
  setPassword(
    @Param("token") token: string,
    @Body(new ZodBodyPipe(setupPasswordBodySchema)) body: z.infer<typeof setupPasswordBodySchema>,
  ) {
    return this.setup.setPassword(token, body.password);
  }

  @Post(":token/totp")
  @Public()
  @HttpCode(204)
  @ApiOperation({
    summary: "Setup step 2: confirm the first 2FA code",
    description:
      "A valid code makes the account active and uses the link up; the person then signs in normally. Wrong codes count toward the per-address limit (20 in 15 minutes).",
  })
  @ApiParam(TOKEN)
  @ApiBody({ schema: openApi(setupCodeBodySchema) })
  @ApiResponse({ status: 204, description: "Setup finished; the account is active" })
  @ApiResponse({ status: 400, description: "The code is not correct", ...ERROR })
  @ApiResponse(LINK_INVALID)
  @ApiResponse({ status: 409, description: "The password step is not done yet", ...ERROR })
  @ApiResponse({ status: 429, description: "Too many failed attempts from this address", ...ERROR })
  async confirmCode(
    @Param("token") token: string,
    @Body(new ZodBodyPipe(setupCodeBodySchema)) body: z.infer<typeof setupCodeBodySchema>,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    await this.setup.confirmCode(token, body.code, requestContextOf(req, this.clientIp));
  }
}
