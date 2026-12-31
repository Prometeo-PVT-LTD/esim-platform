import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueWorker } from "../../src/core/queue/queue-worker.js";
import { AUDIT_CHECK_QUEUE, SECRET_CLEANUP_QUEUE } from "../../src/core/queue/queues.js";
import { AuditCheck } from "../../src/modules/maintenance/audit-check.js";
import { ScheduledJobs } from "../../src/modules/maintenance/scheduled-jobs.js";
import { SecretCleanup } from "../../src/modules/maintenance/secret-cleanup.js";
import { PodmanError } from "../../src/modules/deploy/podman/podman-errors.js";
import { isUuid } from "../../src/core/uuid.js";
import { FakeClock } from "../fake-clock.js";
import { FakePodman } from "../fake-podman.js";
import { type ProvisioningSetup, setUpProvisioning, waitFor } from "./provisioning-setup.js";

// Podman is always the fake here: a real clean-up would look at every secret on the machine.

const HOUR = 60 * 60 * 1000;
// Ten days from now, so the test database is older than the secrets that may be deleted.
const clock = new FakeClock(new Date(Date.now() + 240 * HOUR).toISOString());

/** A fake Podman whose secrets can be given an age. */
class AgedPodman extends FakePodman {
  readonly ages = new Map<string, number | null>();

  async secretNames() {
    return this.names();
  }
  override async inspectSecret(nameOrId: string) {
    const secret = await super.inspectSecret(nameOrId);
    if (!secret) return null;
    const hours = this.ages.get(secret.name) ?? null;
    const changedAt = hours === null ? null : new Date(clock.now().getTime() - hours * HOUR);
    return { ...secret, changedAt };
  }
}

let setup: ProvisioningSetup;
let podman: AgedPodman;
let cleanup: SecretCleanup;
let logged: string[];

beforeAll(async () => {
  setup = await setUpProvisioning({});
});
afterAll(() => setup?.tearDown());

beforeEach(() => {
  podman = new AgedPodman();
  cleanup = new SecretCleanup(podman, setup.prisma, setup.audit, clock);
  logged = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation((text: unknown) => {
      logged.push(`${method}: ${String(text)}`);
    });
  }
});
afterEach(() => vi.restoreAllMocks());

const newSlug = () => `t${randomUUID().replaceAll("-", "").slice(0, 20)}`;

/** Stores a secret that meets every rule for deletion, except for what is given. */
async function plant({
  slug = newSlug(),
  purpose = "sftp-key",
  tenantId = randomUUID() as string,
  hours = 25 as number | null,
  labels = undefined as Record<string, string> | undefined,
  /** The slug on the record of the form. Null: there is no record. */
  formSlug = slug as string | null,
} = {}) {
  const name = `strata-${slug}-${purpose}`;
  await podman.createSecret(
    name,
    "made-up-value",
    labels ?? { "strata.managed": "true", "strata.tenant-id": tenantId },
  );
  podman.ages.set(name, hours);
  if (formSlug !== null && isUuid(tenantId)) {
    await setup.prisma.tenantFormSubmission.create({
      data: { tenantId, slug: formSlug, createdById: setup.staffId },
    });
  }
  return { name, slug, tenantId };
}

const events = (action: string) =>
  setup.prisma.platformAuditEvent.findMany({ where: { action }, orderBy: { createdAt: "asc" } });

async function eventsFor(name: string) {
  return (await events("secret.cleanup")).filter(
    (event) => (event.details as { name: string }).name === name,
  );
}

async function expectLeftAlone(name: string) {
  await cleanup.run();
  expect(podman.names()).toContain(name);
  expect(await eventsFor(name)).toEqual([]);
}

describe("clean-up of leftover secrets", () => {
  it.each(["yesim-token", "sftp-key", "sftp-password"])(
    "deletes an old %s of a tenant that was never created, with an audit event",
    async (purpose) => {
      const { name, tenantId } = await plant({ purpose });
      await cleanup.run();
      expect(podman.names()).toEqual([]);
      const [event, ...others] = await eventsFor(name);
      expect(others).toEqual([]);
      expect(event).toMatchObject({
        platformUserId: null,
        tenantId: null,
        details: { name, tenantId },
      });
      expect(JSON.stringify([event, logged])).not.toContain("made-up-value");
    },
  );

  it.each([
    ["too new", { hours: 23 }],
    ["exactly 24 hours old", { hours: 24 }],
    ["of an unknown age", { hours: null }],
    ["for another purpose", { purpose: "db-password" }],
    ["for an unknown purpose", { purpose: "other" }],
    ["without labels", { labels: {} }],
    ["without a tenant id", { labels: { "strata.managed": "true" } }],
    ["with a tenant id that is not a UUID", { tenantId: "acme" }],
    ["of no recorded form", { formSlug: null }],
    ["of a form for another slug", { formSlug: "other" }],
    ["not marked as ours", { labels: { "strata.tenant-id": randomUUID() } }],
  ])("leaves a secret alone that is %s", async (_, change) => {
    await expectLeftAlone((await plant(change)).name);
  });

  it("leaves a secret alone whose name is not ours", async () => {
    const labels = { "strata.managed": "true", "strata.tenant-id": randomUUID() };
    for (const name of ["acme-sftp-key", "strata-sftp-key", "strata-a-b-sftp-key"]) {
      await podman.createSecret(name, "made-up-value", labels);
      podman.ages.set(name, 100);
      await expectLeftAlone(name);
    }
  });

  it("leaves the secrets of a tenant alone, even a deleted one", async () => {
    for (const deletedAt of [null, new Date()]) {
      const tenantId = await setup.newTenant(deletedAt);
      await expectLeftAlone((await plant({ tenantId })).name);
      const other = await setup.newTenant(deletedAt);
      await expectLeftAlone((await plant({ tenantId: other.toUpperCase() })).name);
    }
  });

  it.each(["running", "exited"])("leaves a slug with %s containers alone", async (status) => {
    const { name, slug } = await plant();
    podman.plant(`strata-${slug}-api`, {}, status);
    await expectLeftAlone(name);
  });

  it("keeps a secret that is older than the database, as after a reset, and says so", async () => {
    const { name } = await plant({ hours: 241 });
    await expectLeftAlone(name);
    expect(logged).toEqual([expect.stringMatching(`^warn: Secret ${name} has no tenant but`)]);
  });

  it("deletes nothing when the age of the database is unknown", async () => {
    const { name } = await plant();
    vi.spyOn(setup.prisma, "$queryRaw").mockResolvedValue([{ createdAt: null }]);
    await cleanup.run();
    expect(podman.names()).toContain(name);
    expect(logged).toEqual([expect.stringMatching(/^error: No leftover secrets were cleaned up/)]);
  });

  it("is not stopped by the containers of a longer slug", async () => {
    const { name, slug } = await plant();
    podman.plant(`strata-${slug}x-api`, {});
    await cleanup.run();
    expect(podman.names()).not.toContain(name);
  });

  it("writes the audit event before it deletes, and deletes nothing without one", async () => {
    const { name } = await plant();
    const remove = vi.spyOn(podman, "removeSecret").mockImplementation(async () => {
      expect(await eventsFor(name)).toHaveLength(1);
    });
    await cleanup.run();
    expect(remove).toHaveBeenCalledOnce();

    remove.mockClear();
    const audit = { appendAlone: () => Promise.reject(new Error("raw postgresql://u:pw@db")) };
    await new SecretCleanup(podman, setup.prisma, audit, clock).run();
    expect(remove).not.toHaveBeenCalled();
    expect(logged.at(-1)).toBe(`error: Leftover secret ${name} was not cleaned up: Error`);
  });

  it("logs a failed delete, goes on with the others, and tries again next time", async () => {
    const first = await plant({ slug: "aaa" });
    const second = await plant({ slug: "bbb" });
    vi.spyOn(podman, "removeSecret").mockRejectedValueOnce(
      new PodmanError("remove", `secret ${first.name}`, "Podman answered with HTTP 500", 500),
    );
    await cleanup.run();
    expect(podman.names()).toEqual([first.name]);
    expect(logged.join()).toContain(`error: Leftover secret ${first.name} was not cleaned up`);

    await cleanup.run();
    expect(podman.names()).toEqual([]);
    expect(await eventsFor(first.name)).toHaveLength(2);
    expect(await eventsFor(second.name)).toHaveLength(1);
  });

  it("keeps a secret that was stored again just before the delete", async () => {
    const { name, tenantId } = await plant();
    const audit = {
      appendAlone: async (event: Parameters<typeof setup.audit.appendAlone>[0]) => {
        const labels = { "strata.managed": "true", "strata.tenant-id": tenantId };
        await podman.replaceSecret(name, "new value", labels);
        return setup.audit.appendAlone(event);
      },
    };
    await new SecretCleanup(podman, setup.prisma, audit, clock).run();
    expect(await podman.readSecretValue(name)).toBe("new value");
  });
});

describe("schedule", () => {
  const schedules = async () => {
    const rows = await setup.prisma.$queryRaw<{ name: string; cron: string; timezone: string }[]>`
      SELECT name, cron, timezone FROM pgboss.schedule ORDER BY name`;
    return rows.map((row) => `${row.name} ${row.cron} ${row.timezone}`);
  };
  const send = (queue: typeof AUDIT_CHECK_QUEUE) =>
    setup.prisma.$transaction((tx) => setup.sender.send(tx, queue, {}));

  it("runs both jobs, and stops the clean-up when it is paused", async () => {
    const worker = new QueueWorker(setup.connection);
    const check = { run: vi.fn(async () => undefined) };
    const clean = { run: vi.fn(async () => undefined) };

    const active = new ScheduledJobs(worker, check, clean);
    await active.onApplicationBootstrap();
    expect(await schedules()).toEqual([
      "audit-check 0 3 * * * UTC",
      "secret-cleanup 15 * * * * UTC",
    ]);
    await send(AUDIT_CHECK_QUEUE);
    await send(SECRET_CLEANUP_QUEUE);
    await waitFor(
      "both jobs",
      async () => check.run.mock.calls.length > 0 && clean.run.mock.calls.length > 0,
    );
    await active.onModuleDestroy();
    clean.run.mockClear();

    // Paused: the schedule is gone, and a run that was already waiting is not picked up.
    await send(SECRET_CLEANUP_QUEUE);
    const paused = new ScheduledJobs(worker, check, null);
    await paused.onApplicationBootstrap();
    expect(await schedules()).toEqual(["audit-check 0 3 * * * UTC"]);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(clean.run).not.toHaveBeenCalled();
    await paused.onModuleDestroy();
  });
});

// Last, because it breaks the audit log of this throwaway database.
describe("audit check", () => {
  it("only logs when the chain is good", async () => {
    await new AuditCheck(setup.prisma, setup.audit).run();
    expect(logged).toEqual([expect.stringMatching(/^log: The audit log is good \(\d+ events\)$/)]);
    expect(await events("audit.chain_broken")).toEqual([]);
  });

  it("logs an error and writes an event without row details when it is broken", async () => {
    const [row] = await events("secret.cleanup");
    await setup.prisma.$executeRaw`ALTER TABLE platform_audit_event DISABLE TRIGGER USER`;
    await setup.prisma
      .$executeRaw`UPDATE platform_audit_event SET action = 'changed' WHERE id = ${row!.id}::uuid`;
    await setup.prisma.$executeRaw`ALTER TABLE platform_audit_event ENABLE TRIGGER USER`;

    await new AuditCheck(setup.prisma, setup.audit).run();
    expect(logged).toEqual([expect.stringMatching(/^error: The audit log is BROKEN/)]);
    const [event, ...others] = await events("audit.chain_broken");
    expect(others).toEqual([]);
    expect(event).toMatchObject({ platformUserId: null, tenantId: null });
    expect(JSON.stringify([event!.details, logged])).not.toContain(row!.id);
  });
});
