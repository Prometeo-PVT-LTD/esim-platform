import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { DeployNotConfiguredError } from "./core/config/deploy-config.js";
import { loadLocalEnvFile } from "./core/config/local-env.js";
import { loadWorkerSettingsOrExit } from "./core/startup.js";
import { WorkerModule } from "./worker.module.js";

loadLocalEnvFile();
const settings = loadWorkerSettingsOrExit();

const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(settings));
app.enableShutdownHooks();
const logger = new Logger("Worker");
logger.log("Worker started.");
if (settings.secretCleanupPaused) {
  logger.warn(
    "The clean-up of leftover secrets is PAUSED, so none are deleted. To turn it on, set " +
      "SECRET_CLEANUP_PAUSED=false and restart the worker",
  );
}
if (!settings.deploy) logger.warn(new DeployNotConfiguredError().message);
