import { Controller, Get } from "@nestjs/common";
import { Public } from "../modules/permissions/access.decorators.js";
import { ApiOkResponse, ApiOperation, ApiProperty, ApiTags } from "@nestjs/swagger";

export class HealthResponse {
  @ApiProperty({ type: String, enum: ["ok"], example: "ok" })
  status!: "ok";
}

@ApiTags("health")
@Controller("health")
export class HealthController {
  @Get()
  @Public()
  @ApiOperation({ summary: "Check that the API is running" })
  @ApiOkResponse({ type: HealthResponse })
  check(): HealthResponse {
    return { status: "ok" };
  }
}
