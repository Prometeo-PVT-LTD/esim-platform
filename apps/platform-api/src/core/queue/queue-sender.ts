import type { Prisma } from "../../generated/prisma/client.js";
import { type QueueConnection, QueueUnavailableError } from "./queue-connection.js";
import type { QueueDefinition } from "./queues.js";

export interface SendOptions {
  /** The message is given to a worker only after this time. */
  readonly delaySeconds?: number;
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
    const id = await boss.send(queue.name, message, { db, startAfter: options.delaySeconds });
    if (id === null) throw new QueueUnavailableError(`Queue ${queue.name} refused the message`);
    return id;
  }
}
