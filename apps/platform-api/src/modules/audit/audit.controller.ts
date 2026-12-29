import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applyDecorators,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UnprocessableEntityException,
} from "@nestjs/common";
import { ApiOperation, ApiProduces, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { CLOCK, type Clock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { ClientIpResolver } from "../../core/http/client-ip.resolver.js";
import { errorBody, standardErrorSchema } from "../../core/http/error-body.js";
import { ZodQueryPipe } from "../../core/http/zod-query.pipe.js";
import { requestContextOf, requestEvent } from "../auth/auth-audit.js";
import { openApi } from "../auth/auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import type { AuditDetails } from "./redact-details.js";
import { verifyAuditChain } from "./audit-chain.js";
import { auditCsv } from "./audit-csv.js";
import type { AuditEvent } from "./audit.repository.js";
import {
  AUDIT_PAGE_DEFAULT,
  AUDIT_PAGE_MAX,
  type AuditFilterQuery,
  auditFilterQuerySchema,
  type AuditListQueryParams,
  auditListQuerySchema,
  auditPageResponseSchema,
  type AuditVerifyResponse,
  auditVerifyResponseSchema,
  EXPORT_MAX_ROWS,
} from "./audit.schemas.js";
import { AuditWriter } from "./audit-writer.js";
import { AuditService, MAX_PAGE_SIZE } from "./audit.service.js";

export const EXPORT_TOO_LARGE = `More than ${EXPORT_MAX_ROWS.toLocaleString("en")} events match. Narrow the filters, for example the date range.`;

const INVALID = {
  status: 422,
  description:
    'A filter is wrong, unknown, or from is not before to: {"error":{"code":"invalid_input","details":{"problems":[…]}}}',
  schema: openApi(standardErrorSchema),
};

const FILTER_QUERIES = [
  ApiQuery({ name: "tenantId", required: false, description: "Events about this tenant (UUID)" }),
  ApiQuery({
    name: "platformUserId",
    required: false,
    description: "Events caused by this staff member (UUID)",
  }),
  ApiQuery({
    name: "action",
    required: false,
    description: "The exact action, e.g. tenant.create",
  }),
  ApiQuery({
    name: "actionPrefix",
    required: false,
    description: "Actions starting with this, e.g. tenant.",
  }),
  ApiQuery({ name: "from", required: false, description: "At or after this ISO 8601 time" }),
  ApiQuery({ name: "to", required: false, description: "Before this ISO 8601 time" }),
];

/** The filters as written to an audit row: only those given, times as ISO text. */
function filtersForAudit(filters: AuditFilterQuery): AuditDetails {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(filters)) {
    if (value instanceof Date) out[name] = value.toISOString();
    else if (typeof value === "string") out[name] = value;
  }
  return out;
}

/** The platform audit log (A05) over HTTP. Every route needs a platform_audit permission. */
@ApiTags("audit")
@Controller("audit")
export class AuditController {
  constructor(
    private readonly service: AuditService,
    private readonly writer: AuditWriter,
    private readonly prisma: PrismaService,
    private readonly clientIp: ClientIpResolver,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  @RequirePermission("platform_audit.view")
  @ApiOperation({
    summary: "List audit events, newest first",
    description: `Filters combine (an event must match all given). Pages of ${AUDIT_PAGE_DEFAULT} by default, at most ${AUDIT_PAGE_MAX}; pass nextCursor as cursor for the next page. New events do not move the pages that follow.`,
  })
  @applyDecorators(...FILTER_QUERIES)
  @ApiQuery({
    name: "limit",
    required: false,
    description: `1 to ${AUDIT_PAGE_MAX}, default ${AUDIT_PAGE_DEFAULT}`,
  })
  @ApiQuery({ name: "cursor", required: false, description: "The nextCursor of the page before" })
  @ApiResponse({ status: 200, schema: openApi(auditPageResponseSchema) })
  @ApiResponse(INVALID)
  list(@Query(new ZodQueryPipe(auditListQuerySchema)) query: AuditListQueryParams) {
    return this.service.list(query);
  }

  @Get("export")
  @RequirePermission("platform_audit.export")
  @ApiOperation({
    summary: "Download the matching audit events as CSV",
    description: `Same filters as GET /audit, newest first, at most ${EXPORT_MAX_ROWS.toLocaleString("en")} rows: when more match, nothing is exported (422) and the filters must be narrowed. Columns: id, created_at, action, actor, platform_user_id, tenant_id, request_id, details (JSON, secrets already redacted). The export itself is audited as platform_audit.exported, with the filters and the row count.`,
  })
  @applyDecorators(...FILTER_QUERIES)
  @ApiProduces("text/csv")
  @ApiResponse({ status: 200, description: "The CSV file (UTF-8, CRLF line ends)" })
  @ApiResponse({
    status: 422,
    description: `${INVALID.description}; or more than ${EXPORT_MAX_ROWS.toLocaleString("en")} events match`,
    schema: INVALID.schema,
  })
  async export(
    @Query(new ZodQueryPipe(auditFilterQuerySchema)) filters: AuditFilterQuery,
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<string> {
    const events: AuditEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.service.list({ ...filters, limit: MAX_PAGE_SIZE, cursor });
      events.push(...page.events);
      cursor = page.nextCursor ?? undefined;
    } while (cursor && events.length <= EXPORT_MAX_ROWS);
    if (events.length > EXPORT_MAX_ROWS) {
      throw new UnprocessableEntityException(errorBody("invalid_input", EXPORT_TOO_LARGE));
    }

    await this.writer.appendAlone(
      requestEvent(
        "platform_audit.exported",
        { type: "staff", userId: staff.userId },
        requestContextOf(req, this.clientIp),
        { filters: filtersForAudit(filters), rows: events.length },
      ),
    );
    const stamp = this.clock.now().toISOString().replace(/[:.]/g, "-");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="platform-audit-${stamp}.csv"`);
    return auditCsv(events);
  }

  @Post("verify")
  @HttpCode(200)
  @RequirePermission("platform_audit.verify")
  @ApiOperation({
    summary: "Check the audit log's hash chain",
    description:
      "Reads every row from the first and stops at the first broken one. Answers 200 either way; ok says which. The check is audited as platform_audit.verified, with the result.",
  })
  @ApiResponse({ status: 200, schema: openApi(auditVerifyResponseSchema) })
  async verify(
    @CurrentStaff() staff: StaffPrincipal,
    @Req() req: IncomingMessage,
  ): Promise<AuditVerifyResponse> {
    const result = await verifyAuditChain(this.prisma);
    const response: AuditVerifyResponse = result.ok
      ? {
          ok: true,
          rowsChecked: result.rows,
          firstBadRowId: null,
          problem: null,
          latestHash: result.latestHash,
        }
      : {
          ok: false,
          rowsChecked: result.position - 1,
          firstBadRowId: result.rowId,
          problem: result.problem,
          latestHash: null,
        };
    await this.writer.appendAlone(
      requestEvent(
        "platform_audit.verified",
        { type: "staff", userId: staff.userId },
        requestContextOf(req, this.clientIp),
        { ...response },
      ),
    );
    return response;
  }
}
