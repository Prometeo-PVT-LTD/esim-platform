import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PodmanTenantSecrets } from "../../src/modules/secrets/podman-secret-store.js";
import type { FormPurpose } from "../../src/modules/secrets/secret-names.js";
import { TenantRef } from "../../src/modules/secrets/tenant-ref.js";
import {
  WorkerCallClient,
  type WorkerCallError,
} from "../../src/modules/worker-calls/worker-call-client.js";
import { FormSecretWriter } from "../../src/modules/worker-calls/worker/form-secret-writer.js";
import { WorkerCallServer } from "../../src/modules/worker-calls/worker/worker-call-server.js";
import { FakePodman } from "../fake-podman.js";
import { type ProvisioningSetup, setUpProvisioning } from "./provisioning-setup.js";

// From the API's client over a real socket to the worker's side, with a real database. Podman
// is the fake: the same store is tested against a real one in tenant-secrets.int.test.ts.

const MARKER = "purple-walrus-picnic";
const ACTION = "secret.orphan_replaced";

let setup: ProvisioningSetup;
let dir: string;
let podman: FakePodman;
let writer: FormSecretWriter;
let server: WorkerCallServer;
let client: WorkerCallClient;
let config: { socketPath: string; key: () => string };
let logged: string[];

beforeAll(async () => {
  setup = await setUpProvisioning({});
});
afterAll(() => setup?.tearDown());

beforeEach(async () => {
  dir = mkdtempSync("/tmp/worker-calls-"); // short: a socket's path may not be long
  const key = randomBytes(32).toString("hex");
  config = { socketPath: join(dir, "worker.sock"), key: () => key };
  podman = new FakePodman();
  writer = new FormSecretWriter(podman, new PodmanTenantSecrets(podman), setup.prisma, setup.audit);
  server = new WorkerCallServer(config, writer);
  await server.onModuleInit();
  client = new WorkerCallClient(config);
  logged = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(Logger.prototype, method).mockImplementation((...parts: unknown[]) => {
      logged.push(parts.map(String).join(" "));
    });
  }
});
afterEach(async () => {
  await server.onModuleDestroy();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const newSlug = () => `t${randomUUID().replaceAll("-", "").slice(0, 20)}`;
const newForm = (slug = newSlug()) => ({ tenantId: randomUUID() as string, slug });
type Form = ReturnType<typeof newForm>;

const send = (form: Form, purpose: FormPurpose = "yesim-token", value = MARKER) =>
  client.storeFormSecret({ ...form, purpose, value }, "request-1");
const refused = (call: Promise<unknown>) =>
  call.then(
    () => expect.unreachable(),
    (error: WorkerCallError) => error.code,
  );
const valueOf = (form: Form, purpose: FormPurpose = "yesim-token") =>
  podman.readSecretValue(`strata-${form.slug}-${purpose}`);
const labelOf = async (form: Form, purpose: FormPurpose = "yesim-token") =>
  (await podman.inspectSecret(`strata-${form.slug}-${purpose}`))?.labels["strata.tenant-id"];

async function addTenant({ tenantId, slug }: Form, change: object = {}) {
  await setup.prisma.tenant.create({
    data: {
      id: tenantId,
      slug,
      name: "Test",
      ownerName: "Owner",
      ownerEmail: "owner@example.com",
      createdById: setup.staffId,
      ...change,
    },
  });
}

const replacedEvents = async (form: Form) =>
  (await setup.prisma.platformAuditEvent.findMany({ where: { action: ACTION } })).filter((event) =>
    (event.details as { name: string }).name.startsWith(`strata-${form.slug}-`),
  );

describe("storing a secret of the form", () => {
  it("creates it with the tenant's label, and can be repeated", async () => {
    const form = newForm();
    const name = `strata-${form.slug}-yesim-token`;
    expect(await send(form)).toEqual({ name, result: "created", removed: null });
    expect(await labelOf(form)).toBe(form.tenantId);
    expect(await send(form)).toEqual({ name, result: "replaced", removed: null });
    expect(await valueOf(form)).toBe(MARKER);
    expect(await send(form, "yesim-token", "newer")).toMatchObject({ result: "replaced" });
    expect(await valueOf(form)).toBe("newer");
    expect(podman.names()).toEqual([name]);
    expect(await replacedEvents(form)).toEqual([]);
  });

  it("replaces the secret of an existing tenant, also while its containers run", async () => {
    const form = newForm();
    await addTenant(form);
    await send(form);
    podman.plant(`strata-${form.slug}-api`, {});
    expect(await send(form, "yesim-token", "newer")).toMatchObject({ result: "replaced" });
  });

  it("keeps only one SFTP secret, whichever came last", async () => {
    const form = newForm();
    await send(form, "sftp-key");
    expect(await send(form, "sftp-password")).toEqual({
      name: `strata-${form.slug}-sftp-password`,
      result: "created",
      removed: `strata-${form.slug}-sftp-key`,
    });
    expect(await send(form, "sftp-key")).toMatchObject({
      removed: `strata-${form.slug}-sftp-password`,
    });
    await send(form, "yesim-token");
    expect(podman.names()).toEqual([
      `strata-${form.slug}-sftp-key`,
      `strata-${form.slug}-yesim-token`,
    ]);
  });
});

describe("a secret that an unfinished form left behind", () => {
  it("is replaced, with an audit event that holds no value", async () => {
    const old = newForm();
    await send(old, "yesim-token", MARKER);
    const next = newForm(old.slug);
    expect(await send(next, "yesim-token", "newer")).toMatchObject({ result: "replaced" });
    expect(await valueOf(next)).toBe("newer");
    expect(await labelOf(next)).toBe(next.tenantId);

    const events = await replacedEvents(old);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      platformUserId: null,
      tenantId: null,
      requestId: "request-1",
      details: {
        name: `strata-${old.slug}-yesim-token`,
        tenantId: old.tenantId,
        newTenantId: next.tenantId,
      },
    });
    expect(JSON.stringify(events) + logged.join()).not.toMatch(new RegExp(`${MARKER}|newer`));
  });

  it("is also removed when it is the other SFTP secret", async () => {
    const old = newForm();
    await send(old, "sftp-key");
    const next = newForm(old.slug);
    expect(await send(next, "sftp-password")).toMatchObject({ result: "created" });
    expect(podman.names()).toEqual([`strata-${old.slug}-sftp-password`]);
    expect(await replacedEvents(old)).toHaveLength(1);
  });

  it("is kept when the event cannot be written", async () => {
    const old = newForm();
    await send(old);
    vi.spyOn(setup.audit, "appendAlone").mockRejectedValueOnce(new Error(MARKER));
    expect(await refused(send(newForm(old.slug), "yesim-token", "newer"))).toBe("worker_refused");
    expect(await valueOf(old)).toBe(MARKER);
    expect(logged.join()).not.toContain(MARKER);
  });

  it("is audited while the form's transaction in the API is still open", async () => {
    const old = newForm();
    await send(old);
    const next = newForm(old.slug);
    // As the form will do it: lock the slug, check it, call the worker, then write.
    await setup.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${next.slug}, 0))`;
      expect(await tx.tenant.count({ where: { slug: next.slug } })).toBe(0);
      expect(await send(next)).toMatchObject({ result: "replaced" });
      expect(await replacedEvents(old)).toHaveLength(1); // committed, before we are
      await tx.tenant.create({
        data: {
          id: next.tenantId,
          slug: next.slug,
          name: "Test",
          ownerName: "Owner",
          ownerEmail: "owner@example.com",
          createdById: setup.staffId,
        },
      });
      await setup.audit.append(tx, {
        actor: { type: "staff", userId: setup.staffId },
        tenantId: next.tenantId,
        action: "tenant.test_created",
        requestId: "request-1",
      });
    });
    expect(await labelOf(next)).toBe(next.tenantId);
  });

  it("stays when the API wrote an audit row first: the worker waits, then gives up", async () => {
    const old = newForm();
    await send(old);
    client = new WorkerCallClient(config, 500);
    await setup.prisma.$transaction(async (tx) => {
      await setup.audit.append(tx, {
        actor: { type: "system" },
        tenantId: null,
        action: "tenant.test_too_early",
        requestId: null,
      });
      expect(await refused(send(newForm(old.slug), "yesim-token", "newer"))).toBe("worker_timeout");
      expect(await valueOf(old)).toBe(MARKER);
    });
  });
});

describe("another tenant's secret", () => {
  it.each([
    ["active", {}],
    ["deleted", { deletedAt: new Date() }],
  ])("is never replaced when that tenant is %s", async (_what, change) => {
    const owner = newForm();
    await send(owner);
    await addTenant(owner, change);
    expect(await refused(send(newForm(owner.slug), "yesim-token", "newer"))).toBe(
      "worker_conflict",
    );
    expect(await valueOf(owner)).toBe(MARKER);
    expect(await labelOf(owner)).toBe(owner.tenantId);
    expect(await replacedEvents(owner)).toEqual([]);
  });

  it("is not replaced either when its tenant gave the slug back", async () => {
    const owner = newForm();
    await send(owner);
    await addTenant(owner, { status: "cancelled", slugReleasedAt: new Date() });
    expect(await refused(send(newForm(owner.slug)))).toBe("worker_conflict");
    expect(await labelOf(owner)).toBe(owner.tenantId);
  });

  it("does not hold back a slug that a cancelled tenant gave back, only one it still has", async () => {
    const old = newForm();
    await addTenant(old, { status: "cancelled" });
    const next = newForm(old.slug);
    expect(await refused(send(next))).toBe("worker_conflict");
    expect(podman.names()).toEqual([]);

    await setup.prisma.tenant.update({
      where: { id: old.tenantId },
      data: { slugReleasedAt: new Date() },
    });
    expect(await send(next)).toMatchObject({ result: "created" });
    expect(await labelOf(next)).toBe(next.tenantId);
  });

  it("cannot be added next to that tenant's own", async () => {
    const owner = newForm();
    await addTenant(owner);
    await send(owner, "sftp-password");
    expect(await refused(send(newForm(owner.slug), "sftp-key"))).toBe("worker_conflict");
    expect(await refused(send({ ...owner, slug: newSlug() }))).toBe("worker_conflict");
    expect(podman.names()).toEqual([`strata-${owner.slug}-sftp-password`]);
  });

  it("is left alone when only the other SFTP secret is somebody else's", async () => {
    const owner = newForm();
    await send(owner, "sftp-key");
    await addTenant(owner, { status: "cancelled", slugReleasedAt: new Date() });
    expect(await refused(send(newForm(owner.slug), "sftp-password"))).toBe("worker_conflict");
    expect(podman.names()).toEqual([`strata-${owner.slug}-sftp-key`]);
  });

  it.each(["running", "exited"])("is kept while its slug has %s containers", async (status) => {
    const old = newForm();
    await send(old);
    podman.plant(`strata-${old.slug}-worker`, {}, status);
    expect(await refused(send(newForm(old.slug)))).toBe("worker_conflict");
    expect(await labelOf(old)).toBe(old.tenantId);
  });

  it("is kept when it does not have our labels", async () => {
    const form = newForm();
    const name = `strata-${form.slug}-yesim-token`;
    await podman.createSecret(name, "planted", { "strata.tenant-id": form.tenantId });
    expect(await refused(send(form))).toBe("worker_conflict");
    expect(await valueOf(form)).toBe("planted");
  });
});

describe("a caller that gave up", () => {
  it("never overwrites what a later call stored", async () => {
    const form = newForm();
    const tenant = TenantRef.of(form.tenantId, form.slug);
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const inspect = podman.inspectSecret.bind(podman);
    vi.spyOn(podman, "inspectSecret").mockImplementationOnce(async (name) => {
      await slow;
      return inspect(name);
    });
    const gone = new AbortController();
    const first = writer.store(tenant, "yesim-token", "first", {
      requestId: "r",
      callerGone: gone.signal,
    });
    const second = send(form, "yesim-token", "second");
    gone.abort();
    release();
    await expect(first).rejects.toMatchObject({ name: "CallerGoneError" });
    expect(await second).toMatchObject({ result: "created" });
    expect(await valueOf(form)).toBe("second");
  });
});
