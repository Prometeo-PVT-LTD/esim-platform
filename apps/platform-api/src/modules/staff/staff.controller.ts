import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { errorBody, standardErrorSchema } from "../../core/http/error-body.js";
import { ZodStandardBodyPipe } from "../../core/http/zod-body.pipe.js";
import { requestContextOf } from "../auth/auth-audit.js";
import { openApi } from "../auth/auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import {
  type InviteBody,
  inviteBodySchema,
  type InviteResponse,
  inviteResponseSchema,
  type RoleBody,
  roleBodySchema,
  staffDetailResponseSchema,
  staffListResponseSchema,
  type UpdateBody,
  updateBodySchema,
  type UpdateResponse,
  updateResponseSchema,
} from "./staff.schemas.js";
import {
  STAFF_MESSAGES,
  type StaffChange,
  StaffService,
  type StaffResult,
} from "./staff.service.js";

const NOT_FOUND = {
  status: 404,
  description: `Unknown id: {"error":{"code":"not_found","message":"${STAFF_MESSAGES.notFound}"}}`,
  schema: openApi(standardErrorSchema),
};
const INVALID = {
  status: 422,
  description:
    'A field is missing or wrong: {"error":{"code":"invalid_input","details":{"problems":[…]}}}',
  schema: openApi(standardErrorSchema),
};
const LINK_ONCE =
  "The answer holds the setup link: the only time it is ever shown. It is never stored (only its hash) and never audited. The person opens it to set a password and 2FA, as the first owner does.";

function notFound(): NotFoundException {
  return new NotFoundException(errorBody("not_found", STAFF_MESSAGES.notFound));
}

const NO_CONTENT = {
  status: 204,
  description: "Done, or nothing to do (already so): nothing changes and nothing is audited",
};

/** 404 for an unknown id, 409 for a refusal; otherwise nothing to return. */
function done(result: StaffChange): void {
  if (!result) throw notFound();
  valueOf(result);
}

/** The value of an accepted change, or the 409 of a refused one. */
function valueOf<T>(result: StaffResult<T>): T {
  if (result.ok) return result.value;
  throw new ConflictException(errorBody(result.refusal, STAFF_MESSAGES[result.refusal]));
}

/** Platform staff: list, one person, invites, changes and status (see README.md). */
@ApiTags("staff")
@Controller("staff")
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Get()
  @RequirePermission("platform_user.view")
  @ApiOperation({
    summary: "All staff",
    description: "Everyone, including invited and disabled people, oldest first.",
  })
  @ApiResponse({ status: 200, schema: openApi(staffListResponseSchema) })
  async list() {
    return { staff: await this.staff.list() };
  }

  @Get(":id")
  @RequirePermission("platform_user.view")
  @ApiOperation({
    summary: "One staff member",
    description:
      "Adds the lock end, the number of passkeys and, while invited, when the open setup link ends. Never the link itself.",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiResponse({ status: 200, schema: openApi(staffDetailResponseSchema) })
  @ApiResponse(NOT_FOUND)
  async detail(@Param("id") id: string) {
    const staff = await this.staff.detail(id);
    if (!staff) throw notFound();
    return staff;
  }

  @Post("invites")
  @RequirePermission("platform_user.create")
  @ApiOperation({
    summary: "Invite a staff member",
    description: `Creates the person as invited with a setup link that works once, for 24 hours (201). If the email belongs to someone still invited, their username, name and role are replaced and they get a new link instead; the old one stops working (200, renewed: true). ${LINK_ONCE} Audited as staff.invited or staff.invite_renewed.`,
  })
  @ApiBody({ schema: openApi(inviteBodySchema) })
  @ApiResponse({ status: 201, description: "Invited", schema: openApi(inviteResponseSchema) })
  @ApiResponse({
    status: 200,
    description: "Already invited: new link",
    schema: openApi(inviteResponseSchema),
  })
  @ApiResponse({
    status: 409,
    description:
      "Refused: code username_taken, email_taken (someone no longer invited has it) or permission_ceiling (the role has permissions you don't hold)",
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse(INVALID)
  async invite(
    @Body(new ZodStandardBodyPipe(inviteBodySchema)) body: InviteBody,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<InviteResponse> {
    const answer = valueOf(
      await this.staff.invite(actor, body, requestContextOf(req, this.clientIp)),
    );
    res.statusCode = answer.renewed ? 200 : 201;
    return answer;
  }

  @Post(":id/invite")
  @HttpCode(200)
  @RequirePermission("platform_user.create")
  @ApiOperation({
    summary: "A new setup link for someone still invited",
    description: `The old link stops working, and an unfinished password or 2FA is cleared, so setup starts again. Works for 24 hours. ${LINK_ONCE} Audited as staff.invite_renewed.`,
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiResponse({ status: 200, schema: openApi(inviteResponseSchema) })
  @ApiResponse(NOT_FOUND)
  @ApiResponse({
    status: 409,
    description:
      "Refused: code not_invited (they finished setup or are disabled) or permission_ceiling",
    schema: openApi(standardErrorSchema),
  })
  async renewLink(
    @Param("id") id: string,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<InviteResponse> {
    const result = await this.staff.renewLink(actor, id, requestContextOf(req, this.clientIp));
    if (!result) throw notFound();
    return valueOf(result);
  }

  @Patch(":id")
  @RequirePermission("platform_user.update")
  @ApiOperation({
    summary: "Change a staff member's name or email",
    description:
      "Give name, email or both. If the person is still invited and the email changes, their old setup link stops working and the answer holds a new one, shown this one time (link; otherwise null). Audited as staff.updated (before and after), unless nothing changed.",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiBody({ schema: openApi(updateBodySchema) })
  @ApiResponse({ status: 200, schema: openApi(updateResponseSchema) })
  @ApiResponse(NOT_FOUND)
  @ApiResponse({
    status: 409,
    description: "Refused: code email_taken",
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse(INVALID)
  async update(
    @Param("id") id: string,
    @Body(new ZodStandardBodyPipe(updateBodySchema)) body: UpdateBody,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<UpdateResponse> {
    const result = await this.staff.update(actor, id, body, requestContextOf(req, this.clientIp));
    if (!result) throw notFound();
    return valueOf(result);
  }

  @Put(":id/role")
  @HttpCode(204)
  @RequirePermission("platform_user.role.change")
  @ApiOperation({
    summary: "Change a staff member's role",
    description:
      "Applies from the person's next request. Audited as staff.role_changed (from and to).",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiBody({ schema: openApi(roleBodySchema) })
  @ApiResponse(NO_CONTENT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse({
    status: 409,
    description:
      "Refused: code own_role (your own), permission_ceiling (the role has permissions you don't hold) or last_owner (the last active or locked owner)",
    schema: openApi(standardErrorSchema),
  })
  @ApiResponse(INVALID)
  async changeRole(
    @Param("id") id: string,
    @Body(new ZodStandardBodyPipe(roleBodySchema)) body: RoleBody,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    done(await this.staff.changeRole(actor, id, body.role, requestContextOf(req, this.clientIp)));
  }

  @Post(":id/disable")
  @HttpCode(204)
  @RequirePermission("platform_user.disable")
  @ApiOperation({
    summary: "Disable a staff member",
    description:
      "Their sessions end at once (each audited as auth.session.revoked, reason disabled), and so do their sign-in step tokens and any open setup link. Audited as staff.disabled.",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiResponse(NO_CONTENT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse({
    status: 409,
    description: "Refused: code own_account (yourself) or last_owner",
    schema: openApi(standardErrorSchema),
  })
  async disable(
    @Param("id") id: string,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    done(await this.staff.disable(actor, id, requestContextOf(req, this.clientIp)));
  }

  @Post(":id/enable")
  @HttpCode(204)
  @RequirePermission("platform_user.enable")
  @ApiOperation({
    summary: "Enable a disabled staff member",
    description:
      "Back to active, or to invited if they never finished setup (then send a new link with POST /staff/{id}/invite). Clears any lock and the failure count. Ended sessions are not restored. Audited as staff.enabled.",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiResponse(NO_CONTENT)
  @ApiResponse(NOT_FOUND)
  async enable(
    @Param("id") id: string,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    done(await this.staff.enable(actor, id, requestContextOf(req, this.clientIp)));
  }

  @Post(":id/unlock")
  @HttpCode(204)
  @RequirePermission("platform_user.unlock")
  @ApiOperation({
    summary: "Unlock a locked staff member",
    description:
      "Lifts the lock now instead of after 15 minutes and clears the failure count. Audited as staff.unlocked.",
  })
  @ApiParam({ name: "id", description: "The staff member's id" })
  @ApiResponse(NO_CONTENT)
  @ApiResponse(NOT_FOUND)
  async unlock(
    @Param("id") id: string,
    @CurrentStaff() actor: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    done(await this.staff.unlock(actor, id, requestContextOf(req, this.clientIp)));
  }
}
