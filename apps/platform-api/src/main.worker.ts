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
logger.log("Worker started. No jobs are registered yet.");
if (!settings.deploy) logger.warn(new DeployNotConfiguredError().message);
