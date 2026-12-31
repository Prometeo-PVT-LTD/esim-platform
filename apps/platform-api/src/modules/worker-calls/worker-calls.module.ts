import { type DynamicModule, Module } from "@nestjs/common";
import type { WorkerCallConfig } from "../../core/config/worker-call-config.js";
import { WorkerCallClient } from "./worker-call-client.js";

/** The API's side of the calls to the worker. Global, so any module can inject the client. */
@Module({})
export class WorkerCallsModule {
  static forRoot(config: WorkerCallConfig | null): DynamicModule {
    return {
      module: WorkerCallsModule,
      global: true,
      providers: [{ provide: WorkerCallClient, useValue: new WorkerCallClient(config) }],
      exports: [WorkerCallClient],
    };
  }
}
