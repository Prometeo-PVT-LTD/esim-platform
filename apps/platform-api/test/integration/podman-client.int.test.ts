import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ContainerSpec,
  PodmanClient,
  type PodmanContainer,
} from "../../src/modules/deploy/podman/podman-client.js";
import { PodmanError } from "../../src/modules/deploy/podman/podman-errors.js";
import { needImage, podman, podmanSocket } from "./podman-test.js";

// Runs every call of the client against a real Podman, so the same file can check each
// version we support. Skipped when PODMAN_SOCKET is not set. Everything it creates has a
// random name starting with "strata-test", and only those names are removed.

/** A small public image, used only here. Removed at the end if this test downloaded it. */
const IMAGE = "docker.io/library/busybox:1.37.0";

const PREFIX = `strata-test${randomBytes(4).toString("hex")}`;
const NETWORK = `${PREFIX}-net`;
const SECRET = `${PREFIX}-secret`;
const VALUE = `made-up value ${randomBytes(8).toString("hex")} é "quoted" \\ {}`;
const LABELS = { "strata.managed": "true", "strata.tenant-id": "00000000-test" };

describe.skipIf(!podmanSocket)("PodmanClient against a real Podman", () => {
  const client = new PodmanClient(podmanSocket ?? null);
  const containers: string[] = [];
  let removeImage = async () => {};

  /** Creates a container that this test removes at the end. */
  async function create(
    name: string,
    script: string,
    more: Partial<ContainerSpec> = {},
  ): Promise<string> {
    const fullName = `${PREFIX}-${name}`;
    containers.push(fullName);
    await client.createContainer({
      name: fullName,
      image: IMAGE,
      command: ["sh", "-c", script],
      env: { PLAIN: "plain-value" },
      labels: LABELS,
      user: "1000:1000",
      network: NETWORK,
      restartPolicy: "no",
      secrets: [{ source: SECRET, target: "database_url", uid: 1000, gid: 1000, mode: 0o400 }],
      ...more,
    });
    return fullName;
  }

  async function until(
    name: string,
    done: (container: PodmanContainer) => boolean,
  ): Promise<PodmanContainer> {
    for (let i = 0; i < 100; i++) {
      const container = await client.inspectContainer(name);
      if (container && done(container)) return container;
      await sleep(100);
    }
    throw new Error(`${name} did not reach the expected state`);
  }

  beforeAll(async () => {
    console.log(`Podman ${await client.version()}`);
    removeImage = await needImage(client, IMAGE);
    await podman("POST", "/networks/create", { name: NETWORK, driver: "bridge", labels: LABELS });
    await client.createSecret(SECRET, VALUE, LABELS);
  });

  afterAll(async () => {
    for (const name of containers) await client.removeContainer(name);
    await client.removeSecret(SECRET);
    await podman("DELETE", `/networks/${NETWORK}`);
    await removeImage();
  });

  it("finds images and networks", async () => {
    expect(await client.imageExists(IMAGE)).toBe(true);
    expect(await client.imageExists("localhost/strata-test-no-such-image:dev")).toBe(false);
    expect(await client.networkExists(NETWORK)).toBe(true);
    expect(await client.networkExists(`${PREFIX}-none`)).toBe(false);
  });

  it("reports a failed pull", async () => {
    // Port 1 on this machine: nothing answers there, and nothing leaves the machine.
    await expect(client.pullImage("127.0.0.1:1/strata-test/none:v0.0.0")).rejects.toThrow(
      /^Podman could not pull image/,
    );
  });

  it("creates, reads, replaces and removes a secret with its labels", async () => {
    const name = `${PREFIX}-changing`;
    try {
      expect(await client.inspectSecret(name)).toBeNull();
      expect(await client.readSecretValue(name)).toBeNull();
      await client.createSecret(name, VALUE, LABELS);
      const created = await client.inspectSecret(name);
      expect(created).toMatchObject({ name, labels: LABELS });
      expect(Math.abs(created!.changedAt!.getTime() - Date.now())).toBeLessThan(60_000);
      expect(await client.secretNames()).toContain(name);
      expect(await client.readSecretValue(name)).toBe(VALUE);

      await expect(client.createSecret(name, "other", LABELS)).rejects.toBeInstanceOf(PodmanError);
      expect(await client.readSecretValue(name)).toBe(VALUE);

      await client.replaceSecret(name, "new value", LABELS);
      expect(await client.readSecretValue(name)).toBe("new value");
      const replaced = await client.inspectSecret(name);
      expect(replaced?.labels).toEqual(LABELS);
      expect(replaced!.changedAt!.getTime()).toBeGreaterThan(created!.changedAt!.getTime());

      // The clean-up of leftovers relies on this: an old id never removes a newer secret.
      expect(replaced!.id).not.toBe(created!.id);
      await client.removeSecret(created!.id);
      expect(await client.readSecretValue(name)).toBe("new value");

      await client.removeSecret(replaced!.id);
      expect(await client.inspectSecret(name)).toBeNull();
    } finally {
      await client.removeSecret(name);
      await client.removeSecret(name);
    }
  });

  it("runs a service: secret file, health, start and stop twice", async () => {
    const name = await create(
      "service",
      [
        'stat -c "%u:%g %a" /run/secrets/database_url',
        "id -u",
        'grep -E "^(CapEff|NoNewPrivs)" /proc/self/status',
        "wc -c < /run/secrets/database_url",
        "touch /tmp/ready",
        'trap "exit 0" TERM',
        "sleep 600 & wait",
      ].join("; "),
      {
        restartPolicy: "always",
        healthCheck: {
          command: ["test", "-f", "/tmp/ready"],
          intervalSeconds: 30,
          timeoutSeconds: 5,
          startPeriodSeconds: 0,
          retries: 3,
        },
      },
    );
    expect(await client.checkHealth(name)).toBe("not-running");
    expect(await client.containerNames()).toContain(name);
    await expect(create("service", "true")).rejects.toBeInstanceOf(PodmanError);

    await client.startContainer(name);
    await client.startContainer(name);
    const running = await until(name, (c) => c.status === "running");
    expect(running).toMatchObject({ name, labels: LABELS, restartCount: 0 });
    for (let i = 0; i < 50 && (await client.checkHealth(name)) !== "healthy"; i++) await sleep(100);
    expect(await client.checkHealth(name)).toBe("healthy");

    const logs = await client.containerLogs(name);
    expect(logs).toContain("1000:1000 400\n1000\n");
    expect(logs).toMatch(/CapEff:\s+0+\n/);
    expect(logs).toMatch(/NoNewPrivs:\s+1\n/);
    expect(logs).toContain(`${Buffer.byteLength(VALUE)}\n`);

    const details = await podman("GET", `/containers/${name}/json`);
    expect(details).toContain("plain-value");
    expect(details).not.toContain(VALUE.slice(0, 24));
    expect(JSON.parse(details).HostConfig.PortBindings ?? {}).toEqual({});

    await client.stopContainer(name, 5);
    await client.stopContainer(name, 5);
    expect((await until(name, (c) => c.status !== "running")).restartCount).toBe(0);
    await client.removeContainer(running.id);
    await client.removeContainer(running.id);
    expect(await client.inspectContainer(name)).toBeNull();
  });

  it("removes a container's unnamed volumes with it", async () => {
    const name = `${PREFIX}-volume`;
    containers.push(name);
    await podman("POST", "/containers/create", {
      name,
      image: IMAGE,
      volumes: [{ Dest: "/data" }],
    });
    const details = JSON.parse(await podman("GET", `/containers/${name}/json`));
    const volume: string = details.Mounts[0].Name;
    expect(await podman("GET", "/volumes/json")).toContain(volume);
    await client.removeContainer(name);
    expect(await podman("GET", "/volumes/json")).not.toContain(volume);
  });

  it("reports a failing health check", async () => {
    const name = await create("sick", 'trap "exit 0" TERM; sleep 600 & wait', {
      healthCheck: {
        command: ["test", "-f", "/tmp/never"],
        intervalSeconds: 30,
        timeoutSeconds: 5,
        startPeriodSeconds: 0,
        retries: 1,
      },
    });
    await client.startContainer(name);
    expect(await client.checkHealth(name)).toBe("unhealthy");
  });

  it("counts the restarts of a crashing container", async () => {
    const name = await create("crashing", "sleep 0.2; exit 1", { restartPolicy: "always" });
    await client.startContainer(name);
    const container = await until(name, (c) => c.restartCount >= 2);
    expect(container.restartCount).toBeGreaterThanOrEqual(2);
  });

  it("runs a one-off command and returns its exit code and output", async () => {
    const name = await create("once", "echo first; echo second >&2; exit 3");
    await client.startContainer(name);
    expect(await client.waitForExit(name, 30_000)).toBe(3);
    expect(await client.waitForExit(name, 30_000)).toBe(3); // it already stopped
    const logs = await client.containerLogs(name);
    expect(logs).toContain("first\n");
    expect(logs).toContain("second\n");
    expect(await client.inspectContainer(name)).toMatchObject({
      // "stopped" until Podman has tidied up after the container, then "exited"
      status: expect.stringMatching(/^(stopped|exited)$/),
      exitCode: 3,
      restartCount: 0,
    });
  });
});
