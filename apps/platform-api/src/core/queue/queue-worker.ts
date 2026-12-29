import { Logger } from "@nestjs/common";
import { errorCode } from "../error-code.js";
import type { QueueConnection } from "./queue-connection.js";
import type { QueueDefinition } from "./queues.js";

/** The signal is aborted when the message took too long or the queue is stopping. */
export type MessageHandler<Message> = (message: Message, signal: AbortSignal) => Promise<void>;

/** What pg-boss is told when a handler fails: a code only, because it saves the error. */
export class MessageFailedError extends Error {
  override readonly name = "MessageFailedError";

  constructor(error: unknown) {
    super(`The message was not handled: ${errorCode(error)}`);
  }
}

/** Takes messages from a queue. Used by the worker only. */
export class QueueWorker {
  readonly #logger = new Logger("Queue");

  constructor(private readonly connection: Pick<QueueConnection, "ready">) {}

  /** Runs the handler for each message, up to `concurrency` at the same time. */
  async work<Message extends object>(
    queue: QueueDefinition<Message>,
    handler: MessageHandler<Message>,
    concurrency: number,
  ): Promise<void> {
    const boss = await this.connection.ready();
    await boss.work<Message>(queue.name, { localConcurrency: concurrency }, async (messages) => {
      for (const { data, signal } of messages) {
        try {
          await handler(data, signal);
        } catch (error) {
          const failed = new MessageFailedError(error);
          this.#logger.error(`Queue ${queue.name}: ${failed.message}`);
          throw failed;
        }
      }
    });
  }

  /**
   * Puts an empty message on the queue at these times (cron, in UTC), however many workers
   * there are. A time missed while no worker ran is made up for once, or skipped.
   */
  async schedule(
    queue: QueueDefinition<object>,
    cron: string,
    missed: "once" | "skip",
  ): Promise<void> {
    const boss = await this.connection.ready();
    await boss.schedule(queue.name, cron, {}, { tz: "UTC", missed });
  }

  /** Removes the schedule, if there is one. */
  async unschedule(queue: QueueDefinition<object>): Promise<void> {
    const boss = await this.connection.ready();
    await boss.unschedule(queue.name);
  }

  /** Takes no more messages. Does not wait for the ones in progress. */
  async stop(queue: QueueDefinition<object>): Promise<void> {
    const boss = await this.connection.ready();
    await boss.offWork(queue.name, { wait: false });
  }
}
