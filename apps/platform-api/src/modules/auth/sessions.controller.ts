import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { PLATFORM_CONFIG, type PlatformConfig } from "../../core/config/config.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { errorBody, standardErrorSchema } from "../../core/http/error-body.js";
import { ZodQueryPipe } from "../../core/http/zod-query.pipe.js";
import { SignedIn } from "../permissions/access.decorators.js";
import { requestContextOf } from "./auth-audit.js";
import {
  endOthersQuerySchema,
  endOthersResponseSchema,
  openApi,
  ownSessionsResponseSchema,
} from "./auth.schemas.js";
import { clearAuthCookies, type CookieOptions } from "./cookies.js";
import { CurrentStaff, type StaffPrincipal } from "./current-staff.js";
import { SessionService } from "./session.service.js";

export const SESSION_NOT_FOUND = "Session not found";

/** A signed-in staff member's own sessions: see them, and end any of them. */
@ApiTags("auth")
@Controller("auth/sessions")
export class SessionsController {
  readonly #cookies: CookieOptions;

  constructor(
    private readonly sessions: SessionService,
    private readonly clientIp: ClientIpResolver,
    @Inject(PLATFORM_CONFIG) config: PlatformConfig,
  ) {
    this.#cookies = { secure: config.APP_ENV !== "development" };
  }

  @Get()
  @SignedIn()
  @ApiOperation({
    summary: "Your open sessions",
    description:
      "Newest first: not ended, within their 12 hours, and used in the last 30 minutes. current marks the session making this request. Never includes a token.",
  })
  @ApiResponse({ status: 200, schema: openApi(ownSessionsResponseSchema) })
  async list(@CurrentStaff() staff: StaffPrincipal) {
    return { sessions: await this.sessions.listOwn(staff.userId, staff.sessionId) };
  }

  @Delete(":id")
  @HttpCode(204)
  @SignedIn()
  @ApiOperation({
    summary: "End one of your sessions",
    description:
      "Its next request is refused (401). Ending the current session also deletes its cookies, as sign-out does. Safe to repeat: an own session already ended answers 204 again. Audited as auth.session.revoked with reason by_self.",
  })
  @ApiParam({ name: "id", description: "The session's id, from GET /auth/sessions" })
  @ApiResponse({ status: 204, description: "Ended (or already ended)" })
  @ApiResponse({
    status: 404,
    description: `Not one of your sessions, or unknown: {"error":{"code":"not_found","message":"${SESSION_NOT_FOUND}"}}`,
    schema: openApi(standardErrorSchema),
  })
  async end(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<void> {
    const result = await this.sessions.endOwn(
      staff.userId,
      id,
      requestContextOf(req, this.clientIp),
    );
    if (result === "not_found") {
      throw new NotFoundException(errorBody("not_found", SESSION_NOT_FOUND));
    }
    if (id === staff.sessionId) clearAuthCookies(res, this.#cookies);
  }

  @Delete()
  @HttpCode(200)
  @SignedIn()
  @ApiOperation({
    summary: "End all your other sessions",
    description:
      "Needs ?except=current; the current session stays open. Each session ended is audited as auth.session.revoked with reason by_self.",
  })
  @ApiQuery({ name: "except", required: true, enum: ["current"] })
  @ApiResponse({ status: 200, schema: openApi(endOthersResponseSchema) })
  @ApiResponse({
    status: 422,
    description: 'except=current is missing: {"error":{"code":"invalid_input"}}',
    schema: openApi(standardErrorSchema),
  })
  async endOthers(
    @Query(new ZodQueryPipe(endOthersQuerySchema)) _query: unknown,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    const ended = await this.sessions.endOthers(
      staff.userId,
      staff.sessionId,
      requestContextOf(req, this.clientIp),
    );
    return { ended };
  }
}
