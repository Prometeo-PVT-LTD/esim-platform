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
  type PlanCreate,
  planCreateSchema,
  type PlanListQuery,
  planListQuerySchema,
  planListResponseSchema,
  planResponseSchema,
  type PlanUpdate,
  planUpdateSchema,
} from "./plans.schemas.js";
import { type PlanAuditEvent, PlansService } from "./plans.service.js";

const INVALID = {
  status: 422,
  description:
    'A field is wrong, missing or unknown: {"error":{"code":"invalid_input","details":{"problems":[…]}}}',
  schema: openApi(standardErrorSchema),
};
const NOT_FOUND = {
  status: 404,
  description: 'No plan has this id: {"error":{"code":"not_found"}}',
  schema: openApi(standardErrorSchema),
};
const conflict = (when: string) => ({
  status: 409,
  description: `${when}: {"error":{"code":"conflict"}}`,
  schema: openApi(standardErrorSchema),
});
const PLAN = { schema: openApi(planResponseSchema) };
const PLAN_ID = { name: "id", description: "The plan's id (UUID)" };

/** The plans we sell. Their limits are the defaults for new tenants. */
@ApiTags("plans")
@Controller("plans")
export class PlansController {
  constructor(
    private readonly plans: PlansService,
    private readonly clientIp: ClientIpResolver,
  ) {}

  @Get()
  @RequirePermission("plan.view")
  @ApiOperation({ summary: "List plans, oldest first", description: "All plans, on one page." })
  @ApiQuery({ name: "status", required: false, enum: ["active", "retired"] })
  @ApiResponse({ status: 200, schema: openApi(planListResponseSchema) })
  @ApiResponse(INVALID)
  async list(@Query(new ZodQueryPipe(planListQuerySchema)) query: PlanListQuery) {
    return { plans: await this.plans.list(query) };
  }

  @Get(":id")
  @RequirePermission("plan.view")
  @ApiOperation({ summary: "Get one plan" })
  @ApiParam(PLAN_ID)
  @ApiResponse({ status: 200, ...PLAN })
  @ApiResponse(NOT_FOUND)
  get(@Param("id") id: string) {
    return this.plans.get(id);
  }

  @Post()
  @RequirePermission("plan.create")
  @ApiOperation({
    summary: "Create a plan",
    description:
      "The code can never change afterwards. Every limit must be given; null means unlimited. The price is in EUR, as text. Audited as plan.create.",
  })
  @ApiBody({ schema: openApi(planCreateSchema) })
  @ApiResponse({ status: 201, ...PLAN })
  @ApiResponse(conflict("Another plan has this code"))
  @ApiResponse(INVALID)
  create(
    @Body(new StrictBodyPipe(planCreateSchema)) body: PlanCreate,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.plans.create(body, this.eventOf(staff, req));
  }

  @Patch(":id")
  @RequirePermission("plan.update")
  @ApiOperation({
    summary: "Change a plan",
    description:
      "A missing field stays as it is; a limit of null means unlimited. The limits of existing tenants do not change. The code cannot be changed. When nothing is different, nothing is saved or audited; otherwise audited as plan.update, which for the description says only that it changed.",
  })
  @ApiParam(PLAN_ID)
  @ApiBody({ schema: openApi(planUpdateSchema) })
  @ApiResponse({ status: 200, ...PLAN })
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The plan is retired"))
  @ApiResponse(INVALID)
  update(
    @Param("id") id: string,
    @Body(new StrictBodyPipe(planUpdateSchema)) body: PlanUpdate,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.plans.update(id, body, this.eventOf(staff, req));
  }

  @Post(":id/retire")
  @HttpCode(200)
  @RequirePermission("plan.retire")
  @ApiOperation({
    summary: "Retire a plan",
    description:
      "It can no longer be chosen for a new tenant, changed or made active again. It is never deleted, and tenants that are on it stay on it. Audited as plan.retire.",
  })
  @ApiParam(PLAN_ID)
  @ApiResponse({ status: 200, ...PLAN })
  @ApiResponse(NOT_FOUND)
  @ApiResponse(conflict("The plan is already retired"))
  retire(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ) {
    return this.plans.retire(id, this.eventOf(staff, req));
  }

  private eventOf(staff: StaffPrincipal, req: IncomingMessage): PlanAuditEvent {
    const context = requestContextOf(req, this.clientIp);
    return (action, details) =>
      requestEvent(action, { type: "staff", userId: staff.userId }, context, details);
  }
}
