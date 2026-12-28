import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { ApiModule } from "./api.module.js";
import { loadLocalEnvFile } from "./core/config/local-env.js";
import { setupRequestId } from "./core/request-id.js";
import { loadSettingsOrExit } from "./core/startup.js";
import { setupSwagger } from "./swagger.js";

loadLocalEnvFile();
const settings = loadSettingsOrExit();

const app = await NestFactory.create(ApiModule.forRoot(settings));
setupRequestId(app);
app.enableShutdownHooks();
setupSwagger(app);
await app.listen(settings.config.PORT);
