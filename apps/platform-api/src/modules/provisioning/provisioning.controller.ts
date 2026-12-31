import {
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { errorBody, standardErrorSchema } from "../../core/http/error-body.js";
import { ZodQueryPipe } from "../../core/http/zod-query.pipe.js";
import { QueueUnavailableError } from "../../core/queue/queue-connection.js";
import { RequestId } from "../../core/request-id.js";
import { Prisma } from "../../generated/prisma/client.js";
import { openApi } from "../auth/auth.schemas.js";
import { CurrentStaff, type StaffPrincipal } from "../auth/current-staff.js";
import { RequirePermission } from "../permissions/access.decorators.js";
import {
  ActiveJobExistsError,
  JobNotFoundError,
  JobStateError,
  TenantNotFoundError,
} from "./provisioning-errors.js";
import type { JobView } from "./provisioning.repository.js";
import {
  JOB_LIST_DEFAULT,
  JOB_LIST_MAX,
  type JobListQuery,
  jobListQuerySchema,
  jobListResponseSchema,
  jobResponseSchema,
} from "./provisioning.schemas.js";
import { type ChangeJobInput, ProvisioningService } from "./provisioning.service.js";

export const JOB_QUEUE_DOWN =
  "The job queue cannot be reached, so nothing was changed. Try again later";

export const JOB_TOO_SLOW = "This took too long, so nothing was changed. Try again later";

const error = (status: number, description: string) => ({
  status,
  description,
  schema: openApi(standardErrorSchema),
});
const JOB_NOT_FOUND = error(404, 'No job has this id: {"error":{"code":"not_found"}}');
const WRONG_STATE = error(
  409,
  'The job\'s state does not allow it. The message says what is possible: {"error":{"code":"conflict"}}',
);
const UNAVAILABLE = error(
  503,
  'The job queue cannot be reached, so nothing was changed: {"error":{"code":"unavailable"}}',
);
const ACCEPTED = {
  status: 202,
  description: "Asked for. The job as it is now, before the worker has done anything",
  schema: openApi(jobResponseSchema),
};
const JOB_ID = { name: "id", description: "The job's id (UUID)" };
const LATER =
  "Answers at once: the worker does the work afterwards. Read the job again to see how far it is.";

/** The jobs that set up and change tenants. The worker runs them; these only show and ask. */
@ApiTags("provisioning")
@Controller()
export class ProvisioningController {
  readonly #logger = new Logger("Provisioning");

  constructor(private readonly provisioning: ProvisioningService) {}

  @Get("provisioning-jobs/:id")
  @RequirePermission("provisioning.view")
  @ApiOperation({
    summary: "Get one provisioning job with its steps",
    description: "Errors are in our own words, and outputs hold names and ids, never a secret.",
  })
  @ApiParam(JOB_ID)
  @ApiResponse({ status: 200, schema: openApi(jobResponseSchema) })
  @ApiResponse(JOB_NOT_FOUND)
  get(@Param("id") id: string) {
    return this.#answer(async () => viewOf(await this.provisioning.get(id)));
  }

  @Get("tenants/:id/provisioning-jobs")
  @RequirePermission("provisioning.view")
  @ApiOperation({
    summary: "List a tenant's provisioning jobs, newest first",
    description: "Also of a cancelled or deleted tenant. An empty list if it never had a job.",
  })
  @ApiParam({ name: "id", description: "The tenant's id (UUID)" })
  @ApiQuery({
    name: "limit",
    required: false,
    description: `1 to ${JOB_LIST_MAX}, default ${JOB_LIST_DEFAULT}`,
  })
  @ApiResponse({ status: 200, schema: openApi(jobListResponseSchema) })
  @ApiResponse(error(404, 'No tenant has this id: {"error":{"code":"not_found"}}'))
  @ApiResponse(error(422, 'The limit is wrong: {"error":{"code":"invalid_input"}}'))
  list(
    @Param("id") id: string,
    @Query(new ZodQueryPipe(jobListQuerySchema)) { limit }: JobListQuery,
  ) {
    return this.#answer(async () => ({
      jobs: (await this.provisioning.listForTenant(id, limit)).map(viewOf),
    }));
  }

  @Post("provisioning-jobs/:id/resume")
  @HttpCode(202)
  @RequirePermission("provisioning.resume")
  @ApiOperation({
    summary: "Resume a job that failed or waits for a person",
    description: `Continues at the step where the job stopped, with fresh attempts. If its clean-up failed, the clean-up is tried again. Refused (409) while a replacement of the Yesim token or the SFTP login is unfinished. ${LATER} Audited as provisioning.resume.`,
  })
  @ApiParam(JOB_ID)
  @ApiResponse(ACCEPTED)
  @ApiResponse(JOB_NOT_FOUND)
  @ApiResponse(WRONG_STATE)
  @ApiResponse(UNAVAILABLE)
  resume(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @RequestId() requestId: string,
  ) {
    return this.#change("resume", { jobId: id, staffId: staff.userId, requestId });
  }

  @Post("provisioning-jobs/:id/cancel")
  @HttpCode(202)
  @RequirePermission("provisioning.cancel")
  @ApiOperation({
    summary: "Cancel a job that has not succeeded",
    description: `The current step finishes first, then everything the job made is removed. ${LATER} Asking again while that is going on changes nothing. Audited as provisioning.cancel.`,
  })
  @ApiParam(JOB_ID)
  @ApiResponse(ACCEPTED)
  @ApiResponse(JOB_NOT_FOUND)
  @ApiResponse(WRONG_STATE)
  @ApiResponse(UNAVAILABLE)
  cancel(
    @Param("id") id: string,
    @CurrentStaff() staff: StaffPrincipal,
    @RequestId() requestId: string,
  ) {
    return this.#change("cancel", { jobId: id, staffId: staff.userId, requestId });
  }

  #change(action: "resume" | "cancel", input: ChangeJobInput) {
    return this.#answer(async () => {
      await this.provisioning[action](input);
      return viewOf(await this.provisioning.get(input.jobId));
    });
  }

  /** Turns our own errors into HTTP answers. Any other is left to SafeErrorFilter. */
  async #answer<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      if (cause instanceof JobNotFoundError || cause instanceof TenantNotFoundError) {
        throw new NotFoundException(errorBody("not_found", cause.message));
      }
      if (cause instanceof JobStateError || cause instanceof ActiveJobExistsError) {
        throw new ConflictException(errorBody("conflict", cause.message));
      }
      if (cause instanceof QueueUnavailableError) {
        this.#logger.error(cause.message);
        throw new ServiceUnavailableException(errorBody("unavailable", JOB_QUEUE_DOWN));
      }
      // Another request had the job for too long.
      if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === "P2028") {
        this.#logger.error("A job was not changed: it took too long");
        throw new ServiceUnavailableException(errorBody("unavailable", JOB_TOO_SLOW));
      }
      throw cause;
    }
  }
}

/** Every field is named, so a new column is never shown by accident. */
function viewOf(job: JobView) {
  return {
    id: job.id,
    tenantId: job.tenantId,
    type: job.type,
    status: job.status,
    currentStep: job.currentStep,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    cancelRequestedAt: job.cancelRequestedAt,
    steps: job.steps.map((step) => ({
      stepKey: step.stepKey,
      position: step.position,
      status: step.status,
      attempts: step.attempts,
      startedAt: step.startedAt,
      finishedAt: step.finishedAt,
      error: step.error,
      output: step.output,
    })),
  };
}
