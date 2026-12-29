import { type DynamicModule, Module } from "@nestjs/common";
import { SECRET_STORE, type SecretStore } from "../secrets/secret-store.js";
import { QueueConnection } from "./queue-connection.js";
import { QueueSender } from "./queue-sender.js";
import { QueueWorker } from "./queue-worker.js";

/** The job queue. Global. The API uses forSender, the worker forWorker. */
@Module({})
export class QueueModule {
  /** Can only send messages. */
  static forSender(): DynamicModule {
    return queueModule("sender");
  }

  /** Can also run jobs, and creates the queue's tables. */
  static forWorker(): DynamicModule {
    return queueModule("worker");
  }
}

function queueModule(role: "worker" | "sender"): DynamicModule {
  const worker = {
    provide: QueueWorker,
    inject: [QueueConnection],
    useFactory: (connection: QueueConnection) => new QueueWorker(connection),
  };
  return {
    module: QueueModule,
    global: true,
    providers: [
      {
        provide: QueueConnection,
        inject: [SECRET_STORE],
        useFactory: async (secrets: SecretStore) =>
          new QueueConnection(await secrets.get("DATABASE_URL"), role),
      },
      {
        provide: QueueSender,
        inject: [QueueConnection],
        useFactory: (connection: QueueConnection) => new QueueSender(connection),
      },
      ...(role === "worker" ? [worker] : []),
    ],
    exports: [QueueSender, ...(role === "worker" ? [QueueWorker] : [])],
  };
}
