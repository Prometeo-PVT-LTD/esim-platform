/**
 * The real worker with a fake workflow, started as its own process by
 * provisioning-process.int.test.ts, so it can be stopped and killed like in production.
 * The step "slow" takes SLOW_MS. Every start and end of a step is written to test_step.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { loadWorkerSettingsOrExit } from "../../src/core/startup.js";
import { WORKFLOW_STEPS } from "../../src/modules/provisioning/workflow-steps.js";
import { WORKFLOWS } from "../../src/modules/provisioning/workflow.js";
import { WorkerModule } from "../../src/worker.module.js";

const KEYS = ["quick", "slow", "last"];
const step = (key: string) => ({
  key,
  run: async ({ jobId }: { jobId: string }) => {
    const note = (event: string) =>
      prisma.$executeRaw`INSERT INTO test_step (job_id, step, event) VALUES (${jobId}, ${key}, ${event})`;
    await note("start");
    if (key === "slow") await sleep(Number(process.env.SLOW_MS));
    await note("end");
  },
});

const module = await Test.createTestingModule({
  imports: [WorkerModule.forRoot(loadWorkerSettingsOrExit())],
})
  .overrideProvider(WORKFLOW_STEPS)
  .useValue({ create: KEYS })
  .overrideProvider(WORKFLOWS)
  .useValue({ create: { steps: KEYS.map(step), cleanUp: step("clean_up") } })
  .compile();
const prisma = module.get(PrismaService);
module.enableShutdownHooks();
await module.init();
console.log("ready");
