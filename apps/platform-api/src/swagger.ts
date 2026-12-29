import type { INestApplication } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { REQUEST_ID_HEADER } from "./core/request-id.js";

/**
 * API documentation: the page is at /docs and the OpenAPI file at /docs-json.
 * Off unless SWAGGER_ENABLED=true, so a live server does not expose it by accident.
 */
export function setupSwagger(app: INestApplication): void {
  if (process.env.SWAGGER_ENABLED !== "true") return;

  const config = new DocumentBuilder()
    .setTitle("eSIM platform API")
    .setDescription("Used only by our own staff, through the platform admin app.")
    .setVersion("0.0.0")
    .addGlobalParameters({
      name: REQUEST_ID_HEADER,
      in: "header",
      required: false,
      description:
        "Identifies the request in the audit log. 1 to 200 visible ASCII characters; a new id is made if it is missing or invalid. Every response returns the id used in the same header.",
      schema: { type: "string", minLength: 1, maxLength: 200 },
    })
    .build();

  // showExtensions: each route shows x-access, or x-permission and x-requires-mfa.
  SwaggerModule.setup("docs", app, () => SwaggerModule.createDocument(app, config), {
    swaggerOptions: { showExtensions: true },
  });
}
