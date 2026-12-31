import type { IncomingMessage } from "node:http";
import { Body, Controller, Param, Put, Req } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { standardErrorSchema } from "../../core/http/error-body.js";
import { StrictBodyPipe } from "../../core/http/strict-body.pipe.js";
import { requestContextOf, requestEvent } from "../auth/auth-audit.js";
import { openApi } from "../auth/auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import {
  sftpLoginDocSchema,
  type SftpLoginForm,
  sftpLoginSchema,
  yesimAccessResponseSchema,
  type YesimTokenForm,
  yesimTokenSchema,
} from "./yesim-access.schemas.js";
import { type YesimAccessAuditEvent, YesimAccessService } from "./yesim-access.service.js";

const error = (status: number, description: string) => ({
  status,
  description,
  schema: openApi(standardErrorSchema),
});
const REPLACED = { status: 200, schema: openApi(yesimAccessResponseSchema) };
const NOT_FOUND = error(404, 'No tenant has this id: {"error":{"code":"not_found"}}');
const WRONG_STATE = error(
  409,
  'The tenant is or may be live, or its job is not stopped or is being cancelled. The message says which: {"error":{"code":"conflict"}}',
);
const INVALID = error(422, 'A field is wrong or unknown: {"error":{"code":"invalid_input"}}');
const UNAVAILABLE = error(
  503,
  'The worker did not confirm that it was stored. Send it again; until then the job cannot be resumed: {"error":{"code":"unavailable"}}',
);
const TENANT_ID = { name: "id", description: "The tenant's id (UUID)" };
const WHEN =
  "Only while the job that sets up the tenant has failed or waits for a person, and go-live was never requested. The job stays stopped: resume it afterwards.";

/** Replaces what staff typed in the new-tenant form, when a check has shown it to be wrong. */
@ApiTags("tenants")
@Controller("tenants")
export class YesimAccessController {
  constructor(
    private readonly access: YesimAccessService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Put(":id/yesim-token")
  @RequirePermission("yesim_connection.token.rotate")
  @ApiOperation({
    summary: "Replace the Yesim token of a tenant that is not live yet",
    description: `${WHEN} The resumed job checks the Yesim API and SFTP again, and makes the containers again if there are any. The token is stored by the worker and is never shown. Audited as yesim_connection.token.rotate_requested and yesim_connection.token.rotate_done.`,
  })
  @ApiParam(TENANT_ID)
  @ApiBody({ schema: openApi(yesimTokenSchema) })
  @ApiResponse(REPLACED)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(WRONG_STATE)
  @ApiResponse(INVALID)
  @ApiResponse(UNAVAILABLE)
  replaceToken(
    @Param("id") id: string,
    @Body(new StrictBodyPipe(yesimTokenSchema)) body: YesimTokenForm,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.access.replaceToken(id, body, this.#callOf(staff, req));
  }

  @Put(":id/sftp-login")
  @RequirePermission("yesim_connection.cdr_access.update")
  @ApiOperation({
    summary: "Replace the SFTP login of a tenant that is not live yet",
    description: `${WHEN} Send the whole login, with either sftpPassword or sftpKey; the one that was stored before is removed. The resumed job checks SFTP again, and makes the containers again if there are any. The saved host key stays, also for another host. To accept another one, confirm it with Yesim and send its exact fingerprint as sftpHostKeyFingerprint. Before the first connection it is saved as the expected one. Audited as yesim_connection.cdr_access.update_requested and yesim_connection.cdr_access.update_done, with the old and new fingerprint.`,
  })
  @ApiParam(TENANT_ID)
  @ApiBody({ schema: openApi(sftpLoginDocSchema) })
  @ApiResponse(REPLACED)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(WRONG_STATE)
  @ApiResponse(INVALID)
  @ApiResponse(UNAVAILABLE)
  replaceSftpLogin(
    @Param("id") id: string,
    @Body(new StrictBodyPipe(sftpLoginSchema)) body: SftpLoginForm,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.access.replaceSftpLogin(id, body, this.#callOf(staff, req));
  }

  #callOf(staff: StaffPrincipal, req: IncomingMessage) {
    const context = requestContextOf(req, this.clientIp);
    const event: YesimAccessAuditEvent = (action, tenantId, details) => ({
      ...requestEvent(action, { type: "staff", userId: staff.userId }, context, details),
      tenantId,
    });
    return { requestId: context.requestId, event };
  }
}
