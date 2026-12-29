import { type DynamicModule, Module } from "@nestjs/common";
import { DEPLOY_CONFIG, type DeployConfig } from "../../../core/config/deploy-config.js";
import { PodmanClient } from "./podman-client.js";

/**
 * Provides the deploy settings and the Podman client. Global, because both the secrets
 * and the deploy module use them. Imported by the worker only.
 */
@Module({})
export class PodmanModule {
  static forRoot(deploy: DeployConfig | null): DynamicModule {
    return {
      module: PodmanModule,
      global: true,
      providers: [
        { provide: DEPLOY_CONFIG, useValue: deploy },
        { provide: PodmanClient, useValue: new PodmanClient(deploy?.podmanSocket ?? null) },
      ],
      exports: [DEPLOY_CONFIG, PodmanClient],
    };
  }
}
