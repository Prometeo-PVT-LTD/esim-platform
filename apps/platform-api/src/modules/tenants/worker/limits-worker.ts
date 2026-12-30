import type { OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import type { QueueWorker } from "../../../core/queue/queue-worker.js";
import { TENANT_LIMITS_QUEUE, TENANT_LIMITS_SWEEP_QUEUE } from "../../../core/queue/queues.js";
import type { LimitsPush } from "./limits-push.js";
import type { LimitsSweep } from "./limits-sweep.js";

/** Every 10 minutes. */
const SWEEP_CRON = "*/10 * * * *";
/** Different tenants at the same time in one worker. One tenant is never sent to twice at once. */
const CONCURRENCY = 5;
/** How long a stopping worker waits for the calls in progress. */
const STOP_WAIT_MS = 5_000;

/** Connects the queues to the push and the sweep, and stops them. */
export class LimitsWorker implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #giveUp = new AbortController();
  readonly #runs = new Set<Promise<void>>();
  #started = false;

  constructor(
    private readonly worker: QueueWorker,
    private readonly push: Pick<LimitsPush, "run">,
    private readonly sweep: Pick<LimitsSweep, "run">,
    /** False when Podman is not set up: the messages then wait for a worker that has it. */
    private readonly canReachTenants: boolean,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.canReachTenants) {
      await this.worker.unschedule(TENANT_LIMITS_SWEEP_QUEUE);
      return;
    }
    this.#started = true;
    await this.worker.work(
      TENANT_LIMITS_QUEUE,
      ({ tenantId }, signal) => this.#run(tenantId, signal),
      CONCURRENCY,
    );
    await this.worker.work(TENANT_LIMITS_SWEEP_QUEUE, () => this.sweep.run(), 1);
    await this.worker.schedule(TENANT_LIMITS_SWEEP_QUEUE, SWEEP_CRON, "once");
  }

  /** A call that is given up is safe to repeat: the message is given out again. */
  async onModuleDestroy(): Promise<void> {
    if (!this.#started) return;
    await this.worker.stop(TENANT_LIMITS_QUEUE).catch(() => undefined);
    await this.worker.stop(TENANT_LIMITS_SWEEP_QUEUE).catch(() => undefined);
    const timer = setTimeout(() => this.#giveUp.abort(), STOP_WAIT_MS);
    await Promise.allSettled(this.#runs);
    clearTimeout(timer);
  }

  async #run(tenantId: string, signal: AbortSignal): Promise<void> {
    const run = this.push.run(tenantId, AbortSignal.any([this.#giveUp.signal, signal]));
    this.#runs.add(run);
    try {
      await run;
    } finally {
      this.#runs.delete(run);
    }
  }
}
