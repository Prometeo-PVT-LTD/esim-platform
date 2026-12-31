import { randomUUID } from "node:crypto";
import type { DeployPodman } from "../src/modules/deploy/podman-deploy-adapter.js";
import type {
  ContainerSpec,
  HealthStatus,
  Labels,
  PodmanContainer,
} from "../src/modules/deploy/podman/podman-client.js";
import { PodmanError } from "../src/modules/deploy/podman/podman-errors.js";
import { InMemorySecretBackend } from "../src/modules/secrets/fake-secret-store.js";

interface FakeContainer extends PodmanContainer {
  readonly spec: ContainerSpec | null;
}

/** An in-memory Podman for the unit tests of the deploy adapter. */
export class FakePodman extends InMemorySecretBackend implements DeployPodman {
  readonly containers = new Map<string, FakeContainer>();
  readonly images = new Set<string>();
  readonly networks = new Set<string>(["tenants"]);
  /** The calls that change something, in order. */
  readonly changes: string[] = [];
  health: HealthStatus = "healthy";
  exitCode = 0;
  logs = "Schema version: 20261222000000_init\n";
  /** Called each time a container is looked up, to change it while the adapter waits. */
  onInspect: (container: FakeContainer) => void = () => undefined;

  /** Changes a container, as time or somebody else would. */
  set(name: string, change: Partial<PodmanContainer>): void {
    this.containers.set(name, { ...this.containers.get(name)!, ...change });
  }

  /** Adds a container that the adapter did not create. */
  plant(name: string, labels: Labels, status = "running"): void {
    const container = { id: randomUUID(), name, labels, status, exitCode: 0, restartCount: 0 };
    this.containers.set(name, { ...container, spec: null });
  }

  async imageExists(image: string) {
    return this.images.has(image);
  }
  async pullImage(image: string) {
    this.changes.push(`pull ${image}`);
    this.images.add(image);
  }
  async networkExists(name: string) {
    return this.networks.has(name);
  }
  async createContainer(spec: ContainerSpec) {
    if (this.containers.has(spec.name)) {
      throw new PodmanError("create", `container ${spec.name}`, "name in use", 500);
    }
    this.changes.push(`create ${spec.name}`);
    this.plant(spec.name, spec.labels, "created");
    const created = { ...this.containers.get(spec.name)!, spec };
    this.containers.set(spec.name, created);
    return created.id;
  }
  async startContainer(id: string) {
    const { name } = this.#get(id);
    this.changes.push(`start ${name}`);
    this.set(name, { status: "running", restartCount: 0 });
  }
  async stopContainer(id: string) {
    const { name } = this.#get(id);
    this.changes.push(`stop ${name}`);
    this.set(name, { status: "exited" });
  }
  async removeContainer(id: string) {
    const { name } = this.#get(id);
    this.changes.push(`remove ${name}`);
    this.containers.delete(name);
  }
  async containerNames() {
    return [...this.containers.keys()];
  }
  async inspectContainer(nameOrId: string) {
    const find = () =>
      [...this.containers.values()].find((c) => c.name === nameOrId || c.id === nameOrId) ?? null;
    const found = find();
    if (found) this.onInspect(found);
    return find();
  }
  async checkHealth() {
    return this.health;
  }
  async waitForExit(id: string) {
    this.set(this.#get(id).name, { status: "exited" });
    return this.exitCode;
  }
  async containerLogs() {
    return this.logs;
  }

  #get(id: string): FakeContainer {
    const found = [...this.containers.values()].find((c) => c.id === id || c.name === id);
    if (!found) throw new PodmanError("find", `container ${id}`, "it does not exist", 404);
    return found;
  }
}
