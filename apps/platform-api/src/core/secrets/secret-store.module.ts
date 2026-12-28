import { type DynamicModule, Module } from "@nestjs/common";
import { SECRET_STORE, type SecretStore } from "./secret-store.js";

/**
 * Provides the SecretStore under the SECRET_STORE token. Global, so any module can inject
 * it. Imported by both the API and the worker. The store is loaded once at startup and
 * passed in here, which also lets a different store replace the file-based one later.
 */
@Module({})
export class SecretStoreModule {
  static forRoot(store: SecretStore): DynamicModule {
    return {
      module: SecretStoreModule,
      global: true,
      providers: [{ provide: SECRET_STORE, useValue: store }],
      exports: [SECRET_STORE],
    };
  }
}
