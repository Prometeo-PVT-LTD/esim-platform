import type { Prisma } from "../../generated/prisma/client.js";
import { errorCode } from "../error-code.js";
import { type QueueConnection, QueueUnavailableError } from "./queue-connection.js";
import type { QueueDefinition } from "./queues.js";

export interface SendOptions {
  /** The message is given to a worker only after this time. */
  readonly delaySeconds?: number;
  /** For a queue with the "singleton" policy: messages with the same key run one at a time. */
  readonly key?: string;
}

/** Puts messages on a queue. Used by the API and the worker. */
export class QueueSender {
  constructor(private readonly connection: Pick<QueueConnection, "ready">) {}

  /**
   * Connects if needed. Call it before opening a transaction, so a queue that cannot be
   * reached never keeps one open.
   */
  async ready(): Promise<void> {
    await this.connection.ready();
  }

  /**
   * Saves a message in the caller's transaction, so it is sent together with the change it
   * belongs to, or not at all. Returns the message's id.
   */
  async send<Message extends object>(
    tx: Prisma.TransactionClient,
    queue: QueueDefinition<Message>,
    message: Message,
    options: SendOptions = {},
  ): Promise<string> {
    const boss = await this.connection.ready();
    const db = {
      executeSql: async (sql: string, values: unknown[] = []) => ({
        rows: await tx.$queryRawUnsafe<unknown[]>(sql, ...values),
      }),
    };
    const id = await boss
      .send(queue.name, message, {
        db,
        startAfter: options.delaySeconds,
        ...(options.key !== undefined && { singletonKey: options.key }),
      })
      .catch((error: unknown) => {
        // The queue is new and no worker of this version has started yet.
        if (errorCode(error) !== "PGBOSS_QUEUE_NOT_FOUND") throw error;
        throw new QueueUnavailableError(`Queue ${queue.name} is missing. Start the worker first`);
      });
    if (id === null) throw new QueueUnavailableError(`Queue ${queue.name} refused the message`);
    return id;
  }
}
