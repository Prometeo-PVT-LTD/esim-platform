import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { PodmanClient } from "../../src/modules/deploy/podman/podman-client.js";
import { needImage, podman, podmanSocket } from "./podman-test.js";

const IMAGE = "docker.io/library/postgres:18.7";
const INIT_SCRIPT = new URL("../../../../infra/tenant-postgres/init.sh", import.meta.url);
const LABELS = { "strata.test": "true" };

export interface TenantPostgres {
  readonly host: string;
  readonly port: number;
  /** The provisioner's URL: what TENANT_DB_ADMIN_URL_FILE holds. */
  readonly adminUrl: string;
  readonly superuserUrl: string;
  readonly passwords: readonly string[];
  /** Everything the server has written to its log. */
  logs(): Promise<string>;
  remove(): Promise<void>;
}

/**
 * Starts a throwaway tenant database server, prepared by the real infra/tenant-postgres/init.sh.
 * It has a random name and a random port on this machine, and its own volume, which is
 * removed with it. The compose databases are never touched.
 */
export async function startTenantPostgres(): Promise<TenantPostgres> {
  const client = new PodmanClient(podmanSocket!);
  const name = `strata-test${randomBytes(4).toString("hex")}-postgres`;
  const superuser = randomBytes(24).toString("hex");
  const provisioner = randomBytes(24).toString("hex");
  const secrets = [
    [`${name}-superuser`, "tenant_db_superuser_password", superuser],
    [`${name}-provisioner`, "tenant_db_provisioner_password", provisioner],
    [`${name}-init`, "/docker-entrypoint-initdb.d/init.sh", readFileSync(INIT_SCRIPT, "utf8")],
  ] as const;

  const removeImage = await needImage(client, IMAGE);
  const remove = async () => {
    await client.removeContainer(name);
    for (const [secret] of secrets) await client.removeSecret(secret);
    await removeImage();
  };

  try {
    for (const [secret, , value] of secrets) await client.createSecret(secret, value, LABELS);
    await podman("POST", "/containers/create", {
      name,
      image: IMAGE,
      labels: LABELS,
      env: { POSTGRES_PASSWORD_FILE: "/run/secrets/tenant_db_superuser_password" },
      secrets: secrets.map(([Source, Target]) => ({
        Source,
        Target,
        UID: 999,
        GID: 999,
        Mode: 0o500,
      })),
      portmappings: [{ container_port: 5432, host_ip: "127.0.0.1" }],
      log_configuration: { driver: "k8s-file" },
    });
    await client.startContainer(name);

    const details = JSON.parse(await podman("GET", `/containers/${name}/json`));
    const port = Number(details.NetworkSettings.Ports["5432/tcp"][0].HostPort);
    const url = (user: string, password: string) =>
      `postgresql://${user}:${password}@127.0.0.1:${port}/postgres`;
    const adminUrl = url("strata_provisioner", provisioner);
    await waitUntilReady(adminUrl);
    return {
      host: "127.0.0.1",
      port,
      adminUrl,
      superuserUrl: url("postgres", superuser),
      passwords: [superuser, provisioner],
      logs: () => client.containerLogs(name, 100_000),
      remove,
    };
  } catch (error) {
    await remove();
    throw error;
  }
}

async function waitUntilReady(url: string): Promise<void> {
  for (let i = 0; ; i++) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    client.on("error", () => undefined);
    try {
      await client.connect();
      return;
    } catch (error) {
      if (i >= 100) throw error;
      await sleep(200);
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}
