import { Module } from "@nestjs/common";
import { SECRET_STORE, type SecretStore } from "../../core/secrets/secret-store.js";
import { PodmanClient } from "../deploy/podman/podman-client.js";
import { PodmanTenantSecrets, TENANT_SECRETS, type TenantSecrets } from "./podman-secret-store.js";
import { TenantSecretValues } from "./tenant-secret-values.js";

/** Tenant secrets. Imported by the worker only. */
@Module({
  providers: [
    {
      provide: TENANT_SECRETS,
      inject: [PodmanClient],
      useFactory: (podman: PodmanClient) => new PodmanTenantSecrets(podman),
    },
    {
      provide: TenantSecretValues,
      inject: [TENANT_SECRETS, SECRET_STORE],
      useFactory: (tenant: TenantSecrets, platform: SecretStore) =>
        new TenantSecretValues(tenant, platform),
    },
  ],
  exports: [TENANT_SECRETS, TenantSecretValues],
})
export class SecretsModule {}
