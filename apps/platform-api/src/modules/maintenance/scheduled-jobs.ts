import type { OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import type { QueueWorker } from "../../core/queue/queue-worker.js";
import { AUDIT_CHECK_QUEUE, SECRET_CLEANUP_QUEUE } from "../../core/queue/queues.js";
import type { AuditCheck } from "./audit-check.js";
import type { SecretCleanup } from "./secret-cleanup.js";

/** Every day at 03:00 UTC. */
const AUDIT_CHECK_CRON = "0 3 * * *";
/** Every hour, at 15 minutes past. */
const SECRET_CLEANUP_CRON = "15 * * * *";

/** Runs the scheduled jobs. The queue gives each run to one worker only. */
export class ScheduledJobs implements OnApplicationBootstrap, OnModuleDestroy {
  #started = false;

  constructor(
    private readonly worker: QueueWorker,
    private readonly auditCheck: Pick<AuditCheck, "run">,
    /** Null when it is paused, or when Podman is not set up. */
    private readonly secretCleanup: Pick<SecretCleanup, "run"> | null,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.#started = true;
    await this.worker.work(AUDIT_CHECK_QUEUE, () => this.auditCheck.run(), 1);
    // Made up for once if no worker ran at that time, so the log is never unchecked for long.
    await this.worker.schedule(AUDIT_CHECK_QUEUE, AUDIT_CHECK_CRON, "once");

    const cleanup = this.secretCleanup;
    if (cleanup) {
      await this.worker.work(SECRET_CLEANUP_QUEUE, () => cleanup.run(), 1);
      await this.worker.schedule(SECRET_CLEANUP_QUEUE, SECRET_CLEANUP_CRON, "skip");
    } else {
      await this.worker.unschedule(SECRET_CLEANUP_QUEUE);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.#started) return;
    await this.worker.stop(AUDIT_CHECK_QUEUE).catch(() => undefined);
    await this.worker.stop(SECRET_CLEANUP_QUEUE).catch(() => undefined);
  }
}
