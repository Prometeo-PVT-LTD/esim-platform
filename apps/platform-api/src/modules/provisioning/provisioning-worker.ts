import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { PrismaService } from "../../core/database/prisma.service.js";
import type { QueueSender } from "../../core/queue/queue-sender.js";
import type { QueueWorker } from "../../core/queue/queue-worker.js";
import { PROVISIONING_QUEUE } from "../../core/queue/queues.js";
import { JobRunRepository } from "./job-run.repository.js";
import type { JobRunner } from "./job-runner.js";

/** Jobs of different tenants that run at the same time in one worker. */
const CONCURRENCY = 3;
/** How long a stopping worker waits for the steps in progress. Compose allows 60 seconds. */
const STOP_WAIT_MS = 45_000;

/** Connects the queue to the runner, and stops both in the right order. */
export class ProvisioningWorker implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #logger = new Logger("Provisioning");
  readonly #stopping = new AbortController();
  readonly #giveUp = new AbortController();
  readonly #runs = new Set<Promise<void>>();
  #started = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: QueueSender,
    private readonly worker: QueueWorker,
    private readonly runner: Pick<JobRunner, "run">,
    private readonly stopWaitMs: number = STOP_WAIT_MS,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.#started = true;
    await this.worker.work(
      PROVISIONING_QUEUE,
      ({ jobId }, signal) => this.#run(jobId, signal),
      CONCURRENCY,
    );
    await this.#continueUnfinished();
  }

  /** Runs before the queue and the database close, because those modules are global. */
  async onModuleDestroy(): Promise<void> {
    if (!this.#started) return;
    this.#stopping.abort();
    await this.worker.stop(PROVISIONING_QUEUE).catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    const timeUp = new Promise((resolve) => (timer = setTimeout(resolve, this.stopWaitMs)));
    await Promise.race([Promise.allSettled(this.#runs), timeUp]);
    clearTimeout(timer);
    if (this.#runs.size > 0) {
      this.#logger.warn("Stopping during a step. It runs again when a worker starts");
    }
    this.#giveUp.abort();
    await Promise.allSettled(this.#runs);
  }

  async #run(jobId: string, signal: AbortSignal): Promise<void> {
    const run = this.runner.run(jobId, {
      stopping: this.#stopping.signal,
      giveUp: AbortSignal.any([this.#giveUp.signal, signal]),
    });
    this.#runs.add(run);
    try {
      await run;
    } finally {
      this.#runs.delete(run);
    }
  }

  /**
   * After a crash the old message is given out again only once its worker is taken for dead.
   * A new message for each unfinished job continues it at once. An extra one does no harm.
   */
  async #continueUnfinished(): Promise<void> {
    const ids = await new JobRunRepository(this.prisma).unfinishedIds();
    for (const jobId of ids) {
      await this.prisma.$transaction((tx) => this.sender.send(tx, PROVISIONING_QUEUE, { jobId }));
    }
    if (ids.length > 0) this.#logger.log(`Continuing ${ids.length} unfinished jobs`);
  }
}
