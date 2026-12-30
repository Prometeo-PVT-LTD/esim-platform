import type { IncomingMessage } from "node:http";
import { Body, Controller, HttpCode, HttpException, HttpStatus, Post, Req } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { errorBody, standardErrorSchema } from "../../core/http/error-body.js";
import { ZodStandardBodyPipe } from "../../core/http/zod-body.pipe.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import { ACCOUNT_MESSAGES, type AccountResult, AccountService } from "./account.service.js";
import { requestContextOf } from "./auth-audit.js";
import {
  type ChangePasswordBody,
  changePasswordBodySchema,
  openApi,
  totpResetConfirmBodySchema,
  totpResetResponseSchema,
} from "./auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "./current-staff.js";

const STATUS = {
  wrong_password: HttpStatus.BAD_REQUEST,
  password_rule: HttpStatus.BAD_REQUEST,
  wrong_code: HttpStatus.BAD_REQUEST,
  no_pending_reset: HttpStatus.CONFLICT,
  too_many_attempts: HttpStatus.TOO_MANY_REQUESTS,
  not_signed_in: HttpStatus.UNAUTHORIZED,
} as const;

/** The value of an accepted request, or its error. */
function valueOf<T>(result: AccountResult<T>): T {
  if (result.ok) return result.value;
  throw new HttpException(errorBody(result.refusal, result.message), STATUS[result.refusal]);
}

const error = (status: number, code: string, message: string) => ({
  status,
  description: `Code ${code}: ${message}`,
  schema: openApi(standardErrorSchema),
});

const LIMITED = error(429, "too_many_attempts", ACCOUNT_MESSAGES.too_many_attempts);

/** A signed-in staff member's own password and 2FA app (see README.md). */
@ApiTags("auth")
@Controller("auth")
export class AccountController {
  constructor(
    private readonly account: AccountService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Post("password")
  @HttpCode(204)
  @RequirePermission("platform_account.password.change")
  @ApiOperation({
    summary: "Change your password",
    description:
      "Needs a 2FA code confirmed in the last 5 minutes. A wrong current password counts toward the account lock (5 failures) and this address's limit. The new password must be 12 to 128 characters. Your other sessions end; this one stays signed in.",
  })
  @ApiBody({ schema: openApi(changePasswordBodySchema) })
  @ApiResponse({ status: 204, description: "Changed" })
  @ApiResponse(error(400, "wrong_password", ACCOUNT_MESSAGES.wrong_password))
  @ApiResponse({
    status: 400,
    description:
      "Code password_rule: the new password is shorter than 12 or longer than 128 characters",
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse(LIMITED)
  async changePassword(
    @CurrentStaff() staff: StaffPrincipal,
    @Body(new ZodStandardBodyPipe(changePasswordBodySchema)) body: ChangePasswordBody,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    valueOf(await this.account.changePassword(staff, body, requestContextOf(req, this.clientIp)));
  }

  @Post("2fa/reset")
  @HttpCode(200)
  @RequirePermission("platform_account.2fa.update")
  @ApiOperation({
    summary: "Reset your 2FA app, part 1: a new secret",
    description:
      "Needs a 2FA code confirmed in the last 5 minutes. Returns a new secret once, as an otpauth:// address for a QR code. Your current app keeps working until you confirm a code from the new one (part 2) from this session, within 5 minutes. Starting again replaces it.",
  })
  @ApiResponse({ status: 200, schema: openApi(totpResetResponseSchema) })
  async startReset(@CurrentStaff() staff: StaffPrincipal) {
    const { otpauthUri, expiresAt } = valueOf(await this.account.startReset(staff));
    return { otpauthUri, expiresAt: expiresAt.toISOString() };
  }

  @Post("2fa/reset/confirm")
  @HttpCode(204)
  @RequirePermission("platform_account.2fa.update")
  @ApiOperation({
    summary: "Reset your 2FA app, part 2: a code from the new secret",
    description:
      "Swaps the new secret in. A wrong code counts toward this address's limit (not the account lock) and the new secret keeps waiting. Your other sessions end; this one stays signed in.",
  })
  @ApiBody({ schema: openApi(totpResetConfirmBodySchema) })
  @ApiResponse({ status: 204, description: "The new 2FA app is in use" })
  @ApiResponse(error(400, "wrong_code", ACCOUNT_MESSAGES.wrong_code))
  @ApiResponse(error(409, "no_pending_reset", ACCOUNT_MESSAGES.no_pending_reset))
  @ApiResponse(LIMITED)
  async confirmReset(
    @CurrentStaff() staff: StaffPrincipal,
    @Body(new ZodStandardBodyPipe(totpResetConfirmBodySchema)) body: { code: string },
    @Req() req: IncomingMessage,
  ): Promise<void> {
    valueOf(
      await this.account.confirmReset(staff, body.code, requestContextOf(req, this.clientIp)),
    );
  }
}
