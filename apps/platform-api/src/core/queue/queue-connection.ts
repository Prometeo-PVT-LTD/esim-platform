import { Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { PgBoss } from "pg-boss";
import { errorCode } from "../error-code.js";
import { QUEUES } from "./queues.js";

export const QUEUE_SCHEMA = "pgboss";

/** The worker waits up to about 2.5 minutes for the database when it starts. */
const WORKER_START_ATTEMPTS = 10;
/** Whoever runs jobs must stop them first, so there is nothing left to wait for. */
const STOP_TIMEOUT_MS = 5_000;

/** The queue cannot be used now. Safe to log: it never repeats a database error's text. */
export class QueueUnavailableError extends Error {
  override readonly name = "QueueUnavailableError";
}

/**
 * The connection to the job queue (pg-boss, in the platform database).
 *
 * - "worker" connects when the app starts. It creates and updates the queue's tables.
 * - "sender" (the API) connects when it is first needed, so the API starts without a
 *   database. It never creates or changes tables, and runs no jobs.
 */
export class QueueConnection implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #logger = new Logger("Queue");
  #started: Promise<PgBoss> | null = null;

  constructor(
    private readonly databaseUrl: string,
    private readonly role: "worker" | "sender",
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.role === "worker") await this.ready();
  }

  /** The running queue. Connects if needed; after a failure the next call tries again. */
  ready(): Promise<PgBoss> {
    this.#started ??= this.#start().catch((error: unknown) => {
      this.#started = null;
      throw error;
    });
    return this.#started;
  }

  async onModuleDestroy(): Promise<void> {
    const boss = await this.#started?.catch(() => null);
    this.#started = null;
    if (boss) await this.#stop(boss);
  }

  async #start(): Promise<PgBoss> {
    const isWorker = this.role === "worker";
    const boss = new PgBoss({
      connectionString: this.databaseUrl,
      schema: QUEUE_SCHEMA,
      migrate: isWorker,
      createSchema: isWorker,
      supervise: isWorker,
      schedule: isWorker,
      ...(isWorker ? {} : { max: 2 }),
    });
    // Without a listener an error event would end the process.
    boss.on("error", (error) => this.#logger.error(`Queue error: ${errorCode(error)}`));
    boss.on("warning", ({ data }) => {
      const type = (data as { type?: unknown } | null)?.type;
      this.#logger.warn(`Queue warning: ${typeof type === "string" ? type : "unknown"}`);
    });

    try {
      await boss.start({ attempts: isWorker ? WORKER_START_ATTEMPTS : 1 });
      if (isWorker) await createQueues(boss);
      return boss;
    } catch (error) {
      await this.#stop(boss);
      throw unavailable(error);
    }
  }

  async #stop(boss: PgBoss): Promise<void> {
    try {
      await boss.stop({ timeout: STOP_TIMEOUT_MS });
    } catch (error) {
      this.#logger.error(`The queue did not stop cleanly: ${errorCode(error)}`);
    }
  }
}

/** Creates the missing queues, and gives the others their current options. */
async function createQueues(boss: PgBoss): Promise<void> {
  for (const { name, policy, options } of QUEUES) {
    await boss.createQueue(name, { ...options, ...(policy && { policy }) });
    // Without the policy: pg-boss refuses it here, because it cannot be changed.
    await boss.updateQueue(name, options);
  }
}

function unavailable(error: unknown): QueueUnavailableError {
  // The two answers pg-boss gives a sender when its tables are missing or too old.
  if (
    error instanceof Error &&
    /^pg-boss (is not installed|database requires)/.test(error.message)
  ) {
    return new QueueUnavailableError(
      "The job queue is not set up in this database, or is out of date. Start the worker first",
    );
  }
  return new QueueUnavailableError(`The job queue could not be reached: ${errorCode(error)}`);
}
