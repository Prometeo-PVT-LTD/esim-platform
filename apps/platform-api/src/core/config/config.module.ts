import { type DynamicModule, Module } from "@nestjs/common";
import { PLATFORM_CONFIG, type PlatformConfig } from "./config.js";

/**
 * Provides the checked, read-only PlatformConfig under the PLATFORM_CONFIG token.
 * Global, so any module can inject it. Imported by both the API and the worker.
 * The config is loaded once at startup and passed in here.
 */
@Module({})
export class ConfigModule {
  static forRoot(config: PlatformConfig): DynamicModule {
    return {
      module: ConfigModule,
      global: true,
      providers: [{ provide: PLATFORM_CONFIG, useValue: config }],
      exports: [PLATFORM_CONFIG],
    };
  }
}
