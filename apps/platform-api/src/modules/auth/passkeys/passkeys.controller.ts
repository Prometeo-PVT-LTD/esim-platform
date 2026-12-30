import type { IncomingMessage } from "node:http";
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientIpResolver } from "../../../core/http/client-ip.resolver.js";
import { errorBody, standardErrorSchema } from "../../../core/http/error-body.js";
import { ZodStandardBodyPipe } from "../../../core/http/zod-body.pipe.js";
import { RequirePermission, SignedIn } from "../../permissions/access.decorators.js";
import { requestContextOf } from "../auth-audit.js";
import { openApi } from "../auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../current-staff.js";
import {
  type AddPasskeyBody,
  addPasskeyBodySchema,
  passkeyListResponseSchema,
  passkeyViewSchema,
} from "./passkey.schemas.js";
import { PASSKEY_MESSAGES, type PasskeyResult, PasskeysService } from "./passkeys.service.js";

/** The value of an accepted request, or its 400/409 error. */
function valueOf<T>(result: PasskeyResult<T>): T {
  if (result.ok) return result.value;
  const body = errorBody(result.refusal, PASSKEY_MESSAGES[result.refusal]);
  throw result.refusal === "passkey_failed"
    ? new BadRequestException(body)
    : new ConflictException(body);
}

/** A signed-in staff member's own passkeys (see README.md). */
@ApiTags("auth")
@Controller("auth/passkeys")
export class PasskeysController {
  constructor(
    private readonly passkeys: PasskeysService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Get()
  @SignedIn()
  @ApiOperation({
    summary: "Your passkeys",
    description:
      "Oldest first. flaggedAt is set when a passkey's sign-in counter didn't move forward, a sign it may have been copied: remove it if you don't recognise this. Never includes key material.",
  })
  @ApiResponse({ status: 200, schema: openApi(passkeyListResponseSchema) })
  async list(@CurrentStaff() staff: StaffPrincipal) {
    return { passkeys: await this.passkeys.list(staff.userId) };
  }

  @Post("options")
  @HttpCode(200)
  @RequirePermission("platform_account.passkey.add")
  @ApiOperation({
    summary: "Step 1 of adding a passkey: options for the browser",
    description:
      "Pass the answer to navigator.credentials.create() (for example with @simplewebauthn/browser). Its challenge works once, for 5 minutes; asking again replaces it. User verification (PIN or biometrics) is required.",
  })
  @ApiResponse({ status: 200, description: "PublicKeyCredentialCreationOptionsJSON" })
  @ApiResponse({
    status: 409,
    description: `Code passkey_limit: ${PASSKEY_MESSAGES.passkey_limit}`,
    schema: openApi(standardErrorSchema),
  })
  async options(@CurrentStaff() staff: StaffPrincipal) {
    return valueOf(await this.passkeys.registrationOptions(staff));
  }

  @Post()
  @HttpCode(201)
  @RequirePermission("platform_account.passkey.add")
  @ApiOperation({
    summary: "Step 2 of adding a passkey: the browser's answer and a name",
    description:
      "Checks the answer against the challenge from step 1, the admin app's origin and RP ID, and that the device verified the user. Audited as auth.passkey.added, or auth.passkey.failed when refused.",
  })
  @ApiBody({ schema: openApi(addPasskeyBodySchema) })
  @ApiResponse({ status: 201, schema: openApi(passkeyViewSchema) })
  @ApiResponse({
    status: 400,
    description: `Code passkey_failed: ${PASSKEY_MESSAGES.passkey_failed}`,
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse({
    status: 409,
    description: "Code passkey_limit or passkey_exists",
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse({
    status: 422,
    description: 'A field is missing or wrong: {"error":{"code":"invalid_input"}}',
    schema: openApi(standardErrorSchema),
  })
  async add(
    @Body(new ZodStandardBodyPipe(addPasskeyBodySchema)) body: AddPasskeyBody,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return valueOf(await this.passkeys.add(staff, body, requestContextOf(req, this.clientIp)));
  }

  @Delete(":id")
  @HttpCode(204)
  @RequirePermission("platform_account.passkey.remove")
  @ApiOperation({
    summary: "Remove one of your passkeys",
    description:
      "The 2FA code still works afterwards, even when no passkey is left. Audited as auth.passkey.removed.",
  })
  @ApiParam({ name: "id", description: "The passkey's id, from GET /auth/passkeys" })
  @ApiResponse({ status: 204, description: "Removed" })
  @ApiResponse({
    status: 404,
    description: `Not one of your passkeys, or unknown: {"error":{"code":"not_found","message":"${PASSKEY_MESSAGES.notFound}"}}`,
    schema: openApi(standardErrorSchema),
  })
  async remove(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    const removed = await this.passkeys.remove(staff, id, requestContextOf(req, this.clientIp));
    if (!removed) throw new NotFoundException(errorBody("not_found", PASSKEY_MESSAGES.notFound));
  }
}
