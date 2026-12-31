import type { IncomingMessage } from "node:http";
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { standardErrorSchema } from "../../core/http/error-body.js";
import { StrictBodyPipe } from "../../core/http/strict-body.pipe.js";
import { ZodQueryPipe } from "../../core/http/zod-query.pipe.js";
import { requestContextOf, requestEvent } from "../auth/auth-audit.js";
import { openApi } from "../auth/auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import {
  newTenantDocSchema,
  type NewTenantForm,
  newTenantResponseSchema,
  newTenantSchema,
} from "./new-tenant.schemas.js";
import { NewTenantService } from "./new-tenant.service.js";
import {
  TENANT_PAGE_DEFAULT,
  TENANT_PAGE_MAX,
  type TenantLimitsUpdate,
  tenantLimitsUpdateSchema,
  type TenantListQuery,
  tenantListQuerySchema,
  tenantPageResponseSchema,
  tenantResponseSchema,
  type TenantUpdate,
  tenantUpdateSchema,
} from "./tenants.schemas.js";
import { type TenantAuditEvent, TenantsService } from "./tenants.service.js";

const INVALID = {
  status: 422,
  description:
    'A field is wrong or unknown: {"error":{"code":"invalid_input","details":{"problems":[…]}}}',
  schema: openApi(standardErrorSchema),
};
const NOT_FOUND = {
  status: 404,
  description: 'No tenant has this id: {"error":{"code":"not_found"}}',
  schema: openApi(standardErrorSchema),
};
const conflict = (when: string) => ({
  status: 409,
  description: `${when}: {"error":{"code":"conflict"}}`,
  schema: openApi(standardErrorSchema),
});
const UNAVAILABLE = {
  status: 503,
  description:
    'The job queue cannot be reached, so nothing was saved: {"error":{"code":"unavailable"}}',
  schema: openApi(standardErrorSchema),
};
const SENT =
  "The tenant's app gets it a moment later: syncStatus is waiting until the tenant has confirmed it, then in_sync.";
const TENANT = { status: 200, schema: openApi(tenantResponseSchema) };
const TENANT_ID = { name: "id", description: "The tenant's id (UUID)" };

/** The companies that use the platform. */
@ApiTags("tenants")
@Controller("tenants")
export class TenantsController {
  constructor(
    private readonly tenants: TenantsService,
    private readonly newTenants: NewTenantService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Get()
  @RequirePermission("tenant.view")
  @ApiOperation({
    summary: "List tenants, newest first",
    description: `Filters combine. Deleted tenants are listed only with status=deleted. Pages of ${TENANT_PAGE_DEFAULT} by default, at most ${TENANT_PAGE_MAX}; pass nextCursor as cursor for the next page.`,
  })
  @ApiQuery({
    name: "status",
    required: false,
    enum: ["provisioning", "trial", "active", "suspended", "cancelled", "deleted"],
  })
  @ApiQuery({
    name: "search",
    required: false,
    description: "Text in the name or slug, in any letter case",
  })
  @ApiQuery({
    name: "limit",
    required: false,
    description: `1 to ${TENANT_PAGE_MAX}, default ${TENANT_PAGE_DEFAULT}`,
  })
  @ApiQuery({ name: "cursor", required: false, description: "The nextCursor of the page before" })
  @ApiResponse({ status: 200, schema: openApi(tenantPageResponseSchema) })
  @ApiResponse(INVALID)
  list(@Query(new ZodQueryPipe(tenantListQuerySchema)) query: TenantListQuery) {
    return this.tenants.list(query);
  }

  @Post()
  @RequirePermission("tenant.create")
  @ApiOperation({
    summary: "Create a tenant and start setting it up",
    description:
      "The new-tenant form. Send either sftpPassword or sftpKey. Also needs the permission yesim_connection.create (MFA). The internal plan also needs the permission plan.internal.assign (MFA); no other retired plan can be chosen. Some slugs are reserved. sftpHost must be on the public internet, and the port is always 22. The Yesim token and the SFTP login are stored by the worker and are never shown again. If anything fails, no tenant is created and the form can be sent again. Audited as tenant.create.",
  })
  @ApiBody({ schema: openApi(newTenantDocSchema) })
  @ApiResponse({ status: 201, schema: openApi(newTenantResponseSchema) })
  @ApiResponse(conflict("The slug is taken, or the plan is retired"))
  @ApiResponse(INVALID)
  @ApiResponse({
    ...UNAVAILABLE,
    description:
      'The worker or the job queue cannot be reached, or new tenants are not set up on this server. No tenant was created: {"error":{"code":"unavailable"}}',
  })
  create(
    @Body(new StrictBodyPipe(newTenantSchema)) body: NewTenantForm,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    const context = requestContextOf(req, this.clientIp);
    return this.newTenants.create(body, staff, context.requestId, (action, tenantId, details) => ({
      ...requestEvent(action, { type: "staff", userId: staff.userId }, context, details),
      tenantId,
    }));
  }

  @Get(":id")
  @RequirePermission("tenant.view")
  @ApiOperation({
    summary: "Get one tenant",
    description:
      "Also a cancelled or deleted one. Server details, secret names and the Yesim connection are never included.",
  })
  @ApiParam(TENANT_ID)
  @ApiResponse(TENANT)
  @ApiResponse(NOT_FOUND)
  get(@Param("id") id: string) {
    return this.tenants.get(id);
  }

  @Patch(":id")
  @RequirePermission("tenant.update")
  @ApiOperation({
    summary: "Change a tenant's details",
    description:
      "Changes the platform's record only. The tenant's own app gets the name and the owner's email once, when it is set up; a later change here does not reach it. The name shown in the tenant's app and the first admin's sign-in email stay as they are. A missing field stays as it is; null clears a field that may be empty. The slug can never change. When nothing is different, nothing is saved or audited; otherwise audited as tenant.update, which for notes says only that they changed.",
  })
  @ApiParam(TENANT_ID)
  @ApiBody({ schema: openApi(tenantUpdateSchema) })
  @ApiResponse(TENANT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The tenant is cancelled or deleted"))
  @ApiResponse(INVALID)
  update(
    @Param("id") id: string,
    @Body(new StrictBodyPipe(tenantUpdateSchema)) body: TenantUpdate,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.tenants.update(id, body, this.eventOf(staff, req));
  }

  @Patch(":id/limits")
  @RequirePermission("tenant_limit.update")
  @ApiOperation({
    summary: "Change a tenant's limits and features",
    description: `A custom deal: isCustom becomes true. A missing field stays as it is; null means unlimited. ${SENT} When nothing is different, nothing is saved, sent or audited; otherwise audited as limit.update.`,
  })
  @ApiParam(TENANT_ID)
  @ApiBody({ schema: openApi(tenantLimitsUpdateSchema) })
  @ApiResponse(TENANT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The tenant is cancelled or deleted, or has no limits yet"))
  @ApiResponse(INVALID)
  @ApiResponse(UNAVAILABLE)
  updateLimits(
    @Param("id") id: string,
    @Body(new StrictBodyPipe(tenantLimitsUpdateSchema)) body: TenantLimitsUpdate,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.tenants.updateLimits(id, body, staff.userId, this.eventOf(staff, req));
  }

  @Post(":id/suspend")
  @HttpCode(200)
  @RequirePermission("tenant.suspend")
  @ApiOperation({
    summary: "Suspend a tenant",
    description: `Locks sign-in and new sales for every user of the tenant. Its containers and background jobs keep running. Only an active or trial tenant. ${SENT} Audited as tenant.suspend.`,
  })
  @ApiParam(TENANT_ID)
  @ApiResponse(TENANT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The tenant is not active or trial, or has no limits yet"))
  @ApiResponse(UNAVAILABLE)
  suspend(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.tenants.suspend(id, this.eventOf(staff, req));
  }

  @Post(":id/resume")
  @HttpCode(200)
  @RequirePermission("tenant.resume")
  @ApiOperation({
    summary: "Resume a suspended tenant",
    description: `Back to trial if its current subscription is a trial, otherwise to active. ${SENT} Audited as tenant.resume.`,
  })
  @ApiParam(TENANT_ID)
  @ApiResponse(TENANT)
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The tenant is not suspended, or has no limits yet"))
  @ApiResponse(UNAVAILABLE)
  resume(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.tenants.resume(id, this.eventOf(staff, req));
  }

  private eventOf(staff: StaffPrincipal, req: IncomingMessage): TenantAuditEvent {
    const context = requestContextOf(req, this.clientIp);
    return (action, tenantId, details) => ({
      ...requestEvent(action, { type: "staff", userId: staff.userId }, context, details),
      tenantId,
    });
  }
}
