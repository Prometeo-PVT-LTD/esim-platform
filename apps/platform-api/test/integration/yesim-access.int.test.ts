import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import type { LoggerService } from "@nestjs/common";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { QueueSender } from "../../src/core/queue/queue-sender.js";
import { SSH_KEY_PROBLEMS } from "../../src/core/ssh-private-key.js";
import type { Prisma, ProvisioningJobStatus } from "../../src/generated/prisma/client.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { JobRunner } from "../../src/modules/provisioning/job-runner.js";
import { PodmanTenantSecrets } from "../../src/modules/secrets/podman-secret-store.js";
import { TENANT_MESSAGES } from "../../src/modules/tenants/tenants.service.js";
import { YESIM_ACCESS_MESSAGES } from "../../src/modules/tenants/yesim-access.service.js";
import {
  WorkerCallClient,
  WorkerCallError,
} from "../../src/modules/worker-calls/worker-call-client.js";
import { FormSecretWriter } from "../../src/modules/worker-calls/worker/form-secret-writer.js";
import { WorkerCallServer } from "../../src/modules/worker-calls/worker/worker-call-server.js";
import { FakePodman } from "../fake-podman.js";
import { newSshKey } from "../test-settings.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

// The real API and the worker's real side of the socket, on one real database. Only Podman is
// the fake. The steps have the real names, and code made up here.

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
const STEPS = [
  "validate",
  "verify_yesim_api",
  "verify_sftp",
  "create_database",
  "deploy_runtime",
  "bootstrap",
];
const OLD_PRINT = `SHA256:${"a".repeat(43)}`;
const NEW_PRINT = `SHA256:${"b".repeat(43)}`;

/** Made up. All of them are searched for at the end. */
const values = {
  oldToken: "purple-walrus-picnic",
  newToken: "yellow-otter-parade",
  oldPassword: "orange-badger & breakfast",
  newPassword: "green-heron & supper",
  key: `${newSshKey().trim()}\n`,
};

class LogRecorder implements LoggerService {
  text = "";
  readonly #add = (...parts: unknown[]) => {
    for (const part of parts) this.text += `${inspect(part, { depth: null, showHidden: true })}\n`;
  };
  log = this.#add;
  error = this.#add;
  warn = this.#add;
  debug = this.#add;
  verbose = this.#add;
}

let counter = 0;
const next = () => (counter += 1);
const newRequestId = () => `access-${next()}`;

describe("replacing the Yesim token and the SFTP login", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  let dir: string;
  let server: WorkerCallServer;
  let queue: QueueConnection;
  let planId: string;
  const podman = new FakePodman();
  const logs = new LogRecorder();
  let answers = "";
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;
  let ownerWithoutMfa: Jar;
  const callKey = randomBytes(32).toString("hex");

  const startServer = async () => {
    const audit = new AuditWriter(prisma);
    const writer = new FormSecretWriter(podman, new PodmanTenantSecrets(podman), prisma, audit);
    server = new WorkerCallServer(
      { socketPath: join(dir, "worker.sock"), key: () => callKey },
      writer,
    );
    await server.onModuleInit();
  };

  beforeAll(async () => {
    dir = mkdtempSync("/tmp/yesim-access-"); // short: a socket's path may not be long
    writeFileSync(join(dir, "call_file"), callKey);
    t = await startAuthApp({
      workflowSteps: { create: STEPS },
      env: {
        WORKER_CALL_SOCKET: join(dir, "worker.sock"),
        WORKER_CALL_KEY_FILE: join(dir, "call_file"),
        TENANT_BASE_DOMAIN: "localhost",
      },
    });
    t.app.useLogger(logs);
    prisma = t.app.get(PrismaService);
    await startServer();
    queue = new QueueConnection(t.db.url, "worker");
    await queue.ready();
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.90.${next()}`);
    }
    const second = await t.createStaff({ role: "owner" });
    ownerWithoutMfa = await t.signIn(second, `198.18.90.${next()}`);
    await confirmMfa();
    const plan = await prisma.subscriptionPlan.create({
      data: {
        code: "YESIM_ACCESS",
        name: "Starter",
        price: "1",
        billingInterval: "monthly",
        isolationTier: "dedicated_server",
      },
    });
    planId = plan.id;
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await server?.onModuleDestroy();
    await queue?.onModuleDestroy();
    await t?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function confirmMfa() {
    t.clock.advance({ seconds: 30 });
    for (const role of ROLES) {
      const reply = await t.post(
        "/auth/mfa",
        { code: staff[role].code() },
        { cookies: jars[role] },
      );
      if (reply.status !== 204) throw new Error(`/auth/mfa answered ${reply.status}`);
    }
  }

  async function send(
    method: string,
    path: string,
    body?: object,
    as: PlatformRole | Jar | null = "operator",
    requestId = newRequestId(),
  ): Promise<Reply> {
    const cookies = typeof as === "string" ? jars[as] : (as ?? undefined);
    const reply = await t.request(method, path, { body, cookies, requestId });
    answers += reply.text;
    return reply;
  }
  const errorOf = (reply: Reply) => reply.body.error as { code: string; message: string };

  interface Made {
    readonly id: string;
    readonly slug: string;
    readonly jobId: string;
  }

  /** A tenant from the real form, whose job stopped in this step. */
  async function stoppedTenant(
    step = "verify_sftp",
    status: "failed" | "waiting_manual" = "waiting_manual",
  ): Promise<Made> {
    const slug = `access${next()}`;
    const reply = await send("POST", "/tenants", {
      name: "Acme Mobile",
      slug,
      ownerName: "Ann Example",
      ownerEmail: "ann@example.com",
      planId,
      yesimToken: values.oldToken,
      sftpHost: "old.example.com",
      sftpUsername: "old",
      sftpPassword: values.oldPassword,
    });
    if (reply.status !== 201) throw new Error(`POST /tenants answered ${reply.status}`);
    const { id } = reply.body.tenant as { id: string };
    const jobId = reply.body.provisioningJobId as string;
    await stopJob(jobId, step, status);
    await prisma.yesimConnection.update({
      where: { tenantId: id },
      data: { sftpHostKeyFingerprint: OLD_PRINT },
    });
    return { id, slug, jobId };
  }

  async function stopJob(jobId: string, step: string, status: "failed" | "waiting_manual") {
    await prisma.provisioningJob.update({
      where: { id: jobId },
      data: { status, currentStep: step },
    });
    const position = STEPS.indexOf(step) + 1;
    const now = new Date();
    await prisma.provisioningJobStep.updateMany({
      where: { provisioningJobId: jobId, position: { lt: position } },
      data: {
        status: "done",
        attempts: 1,
        startedAt: now,
        finishedAt: now,
        output: { made: "it" },
      },
    });
    await prisma.provisioningJobStep.updateMany({
      where: { provisioningJobId: jobId, position },
      data: { status, attempts: 3, startedAt: now, finishedAt: now, error: "Made up" },
    });
  }

  const token = (tenant: Made, as?: PlatformRole | Jar | null, requestId?: string) =>
    send(
      "PUT",
      `/tenants/${tenant.id}/yesim-token`,
      { yesimToken: values.newToken },
      as,
      requestId,
    );
  const newLogin = (changes: object = {}) => ({
    sftpHost: "new.example.com",
    sftpUsername: "new",
    sftpPassword: values.newPassword,
    ...changes,
  });
  const withKey = { sftpPassword: undefined, sftpKey: values.key };
  const login = (
    tenant: Made,
    changes: object = {},
    as?: PlatformRole | Jar | null,
    requestId?: string,
  ) => send("PUT", `/tenants/${tenant.id}/sftp-login`, newLogin(changes), as, requestId);
  const resume = (tenant: Made) => send("POST", `/provisioning-jobs/${tenant.jobId}/resume`);
  const cancel = (tenant: Made) =>
    send("POST", `/provisioning-jobs/${tenant.jobId}/cancel`, undefined, "owner");

  const secretOf = ({ slug }: Made, purpose: string) =>
    podman.readSecretValue(`strata-${slug}-${purpose}`);
  const purposesOf = ({ slug }: Made) =>
    podman
      .names()
      .filter((name) => name.startsWith(`strata-${slug}-`))
      .map((name) => name.slice(`strata-${slug}-`.length));
  const connectionOf = ({ id }: Made) =>
    prisma.yesimConnection.findUniqueOrThrow({
      where: { tenantId: id },
      select: {
        cdrHost: true,
        sftpUsername: true,
        cdrSecretRef: true,
        tokenSecretRef: true,
        sftpHostKeyFingerprint: true,
        tokenChangePendingAt: true,
        sftpLoginChangePendingAt: true,
      },
    });
  /** Which replacements are marked as unfinished. */
  const pendingOf = async (tenant: Made) => {
    const { tokenChangePendingAt, sftpLoginChangePendingAt } = await connectionOf(tenant);
    return [tokenChangePendingAt && "token", sftpLoginChangePendingAt && "login"].filter(Boolean);
  };
  const actionsOf = async (requestId: string) =>
    (await auditOf(requestId)).map((event) => event.action.replace("yesim_connection.", ""));
  const UNFINISHED = "A login replacement is unfinished; send it again: ";
  const expectResumeRefused = async (tenant: Made, kind: string) => {
    const before = await stateOf(tenant);
    const reply = await resume(tenant);
    expect(reply.status).toBe(409);
    expect(errorOf(reply)).toEqual({ code: "conflict", message: UNFINISHED + kind });
    expect(await stateOf(tenant)).toEqual(before);
  };
  const statusesOf = async ({ jobId }: Made) => {
    const job = await prisma.provisioningJob.findUniqueOrThrow({
      where: { id: jobId },
      include: { steps: { orderBy: { position: "asc" } } },
    });
    return [job.status, ...job.steps.map((step) => `${step.status} ${step.attempts}`)];
  };
  const auditOf = (requestId: string) =>
    prisma.platformAuditEvent.findMany({ where: { requestId }, orderBy: { createdAt: "asc" } });

  /** Everything a refused request must leave alone. */
  const stateOf = async (tenant: Made) => ({
    statuses: await statusesOf(tenant),
    connection: await connectionOf(tenant),
    purposes: purposesOf(tenant),
    token: await secretOf(tenant, "yesim-token"),
    password: await secretOf(tenant, "sftp-password"),
  });

  describe("who may do it", () => {
    it.each([
      ["yesim-token", token],
      ["sftp-login", (tenant: Made, as: PlatformRole | null) => login(tenant, {}, as)],
    ] as const)("%s", async (_name, replace) => {
      const expected = { owner: 200, operator: 200, support: 403, billing: 403 };
      for (const role of [...ROLES, null]) {
        const tenant = await stoppedTenant();
        const before = await stateOf(tenant);
        const reply = await replace(tenant, role);
        const status = role ? expected[role] : 401;
        expect({ role, status: reply.status }).toEqual({ role, status });
        if (status === 403) expect(errorOf(reply).code).toBe("forbidden");
        if (status === 200) expect(reply.body).toEqual({ provisioningJobId: tenant.jobId });
        else expect(await stateOf(tenant)).toEqual(before);
      }
    });

    it("only with a 2FA code from the last 5 minutes", async () => {
      const tenant = await stoppedTenant();
      const before = await stateOf(tenant);
      const expectRefused = async (as: PlatformRole | Jar) => {
        for (const reply of [await token(tenant, as), await login(tenant, {}, as)]) {
          expect([reply.status, errorOf(reply).code]).toEqual([403, "mfa_required"]);
        }
        expect(await stateOf(tenant)).toEqual(before);
      };
      await expectRefused(ownerWithoutMfa);
      t.clock.advance({ seconds: 5 * 60 + 1 });
      await expectRefused("owner");
      await confirmMfa();
    });
  });

  describe("a new token", () => {
    it("is stored, and both checks run again", async () => {
      const tenant = await stoppedTenant("verify_sftp");
      const connection = await connectionOf(tenant);
      const requestId = newRequestId();
      expect((await token(tenant, "operator", requestId)).status).toBe(200);
      expect(await secretOf(tenant, "yesim-token")).toBe(values.newToken);
      expect(await secretOf(tenant, "sftp-password")).toBe(values.oldPassword);
      expect(await connectionOf(tenant)).toEqual(connection);
      // Still stopped, until somebody resumes it.
      expect(await statusesOf(tenant)).toEqual([
        "waiting_manual",
        "done 1",
        "pending 0",
        "pending 0",
        "pending 0",
        "pending 0",
        "pending 0",
      ]);
      const name = `strata-${tenant.slug}-yesim-token`;
      const who = { platformUserId: staff.operator.id, tenantId: tenant.id, requestId };
      const events = await auditOf(requestId);
      expect(events).toMatchObject([
        {
          ...who,
          action: "yesim_connection.token.rotate_requested",
          details: {
            jobId: tenant.jobId,
            name,
            stepsReset: ["verify_yesim_api", "verify_sftp"],
          },
        },
        {
          ...who,
          action: "yesim_connection.token.rotate_done",
          details: { jobId: tenant.jobId, name, result: "replaced" },
        },
      ]);
      expect(await pendingOf(tenant)).toEqual([]);
    });
  });

  describe("a new SFTP login", () => {
    it("is stored, and only the SFTP check runs again", async () => {
      const tenant = await stoppedTenant("verify_sftp", "failed");
      const requestId = newRequestId();
      expect((await login(tenant, {}, "owner", requestId)).status).toBe(200);
      expect(await statusesOf(tenant)).toEqual([
        "failed",
        "done 1",
        "done 1",
        "pending 0",
        "pending 0",
        "pending 0",
        "pending 0",
      ]);
      expect(await connectionOf(tenant)).toMatchObject({
        cdrHost: "new.example.com",
        sftpUsername: "new",
        cdrSecretRef: `strata-${tenant.slug}-sftp-password`,
        sftpHostKeyFingerprint: OLD_PRINT, // also for a new host
      });
      expect(await secretOf(tenant, "sftp-password")).toBe(values.newPassword);
      expect(await secretOf(tenant, "yesim-token")).toBe(values.oldToken);
      const name = `strata-${tenant.slug}-sftp-password`;
      const who = { platformUserId: staff.owner.id, tenantId: tenant.id, requestId };
      expect(await pendingOf(tenant)).toEqual([]);
      expect(await auditOf(requestId)).toMatchObject([
        {
          ...who,
          action: "yesim_connection.cdr_access.update_requested",
          details: { jobId: tenant.jobId, name, stepsReset: ["verify_sftp"] },
        },
        {
          ...who,
          action: "yesim_connection.cdr_access.update_done",
          details: {
            jobId: tenant.jobId,
            name,
            result: "replaced",
            before: {
              sftpHost: "old.example.com",
              sftpUsername: "old",
              hostFingerprint: OLD_PRINT,
            },
            after: { sftpHost: "new.example.com", sftpUsername: "new", hostFingerprint: OLD_PRINT },
          },
        },
      ]);
    });

    it("from a password to a key and back: only the new one is left", async () => {
      const tenant = await stoppedTenant();
      expect((await login(tenant, withKey)).status).toBe(200);
      expect(purposesOf(tenant)).toEqual(["sftp-key", "yesim-token"]);
      expect(await secretOf(tenant, "sftp-key")).toBe(values.key);
      expect((await connectionOf(tenant)).cdrSecretRef).toBe(`strata-${tenant.slug}-sftp-key`);

      const requestId = newRequestId();
      expect((await login(tenant, {}, "operator", requestId)).status).toBe(200);
      expect(purposesOf(tenant)).toEqual(["sftp-password", "yesim-token"]);
      expect((await connectionOf(tenant)).cdrSecretRef).toBe(`strata-${tenant.slug}-sftp-password`);
      expect((await auditOf(requestId))[1]!.details).toMatchObject({
        name: `strata-${tenant.slug}-sftp-password`,
        result: "created",
        removed: `strata-${tenant.slug}-sftp-key`,
      });
    });

    it("with a new fingerprint: it is saved, and the old and the new one are audited", async () => {
      const tenant = await stoppedTenant();
      const requestId = newRequestId();
      const reply = await login(
        tenant,
        { sftpHostKeyFingerprint: ` ${NEW_PRINT} ` },
        "operator",
        requestId,
      );
      expect(reply.status).toBe(200);
      expect((await connectionOf(tenant)).sftpHostKeyFingerprint).toBe(NEW_PRINT);
      expect((await auditOf(requestId))[1]!.details).toMatchObject({
        before: { hostFingerprint: OLD_PRINT },
        after: { hostFingerprint: NEW_PRINT },
      });
    });

    it("before the first connection: a fingerprint is saved if one is sent", async () => {
      const tenant = await stoppedTenant();
      await prisma.yesimConnection.update({
        where: { tenantId: tenant.id },
        data: { sftpHostKeyFingerprint: null },
      });
      expect((await login(tenant)).status).toBe(200);
      expect((await connectionOf(tenant)).sftpHostKeyFingerprint).toBeNull();
      const requestId = newRequestId();
      const change = { sftpHostKeyFingerprint: NEW_PRINT };
      expect((await login(tenant, change, "operator", requestId)).status).toBe(200);
      expect((await connectionOf(tenant)).sftpHostKeyFingerprint).toBe(NEW_PRINT);
      expect((await auditOf(requestId))[1]!.details).toMatchObject({
        before: { hostFingerprint: null },
        after: { hostFingerprint: NEW_PRINT },
      });
    });

    it.each([
      ["no login", { sftpPassword: undefined }, "", "Send either sftpPassword or sftpKey"],
      ["both logins", { sftpKey: values.key }, "", "Send either sftpPassword or sftpKey"],
      ["a private address", { sftpHost: "10.0.0.1" }, "sftpHost", "public internet"],
      ["our own service", { sftpHost: "tenant-postgres" }, "sftpHost", "public internet"],
      ["no host", { sftpHost: undefined }, "sftpHost", ""],
      ["no user name", { sftpUsername: undefined }, "sftpUsername", ""],
      [
        "a cut-off key",
        { sftpPassword: undefined, sftpKey: values.key.slice(0, 200) },
        "sftpKey",
        SSH_KEY_PROBLEMS.notAKey,
      ],
      ["a port", { sftpPort: 22 }, "", "Unknown field"],
      [
        "half a fingerprint",
        { sftpHostKeyFingerprint: "SHA256:abc" },
        "sftpHostKeyFingerprint",
        "",
      ],
      [
        "an MD5 fingerprint",
        { sftpHostKeyFingerprint: Array(16).fill("ab").join(":") },
        "sftpHostKeyFingerprint",
        "",
      ],
    ])("is refused: %s", async (_what, change, path, message) => {
      const tenant = await stoppedTenant();
      const before = await stateOf(tenant);
      const reply = await login(tenant, change);
      expect(reply.status).toBe(422);
      expect(errorOf(reply)).toMatchObject({
        code: "invalid_input",
        details: { problems: [{ path, message: expect.stringContaining(message) }] },
      });
      expect(await stateOf(tenant)).toEqual(before);
    });
  });

  it.each(["deploy_runtime", "bootstrap"])(
    "after %s had started, the containers are made again too",
    async (step) => {
      const all = ["verify_yesim_api", "verify_sftp", "deploy_runtime"];
      for (const [replace, reset] of [
        [token, all],
        [(tenant: Made, as: PlatformRole, id: string) => login(tenant, {}, as, id), all.slice(1)],
      ] as const) {
        const tenant = await stoppedTenant(step, "failed");
        const requestId = newRequestId();
        expect((await replace(tenant, "operator", requestId)).status).toBe(200);
        const steps = await prisma.provisioningJobStep.findMany({
          where: { provisioningJobId: tenant.jobId, status: "pending", attempts: 0 },
          orderBy: { position: "asc" },
        });
        const fresh = steps.map((row) => row.stepKey);
        expect(fresh).toEqual(step === "bootstrap" ? reset : [...reset, "bootstrap"]);
        for (const row of steps) expect(row).toMatchObject({ error: null, output: null });
        expect((await auditOf(requestId))[0]!.details).toMatchObject({ stepsReset: reset });
      }
    },
  );

  describe("is refused", () => {
    const job = (data: Prisma.ProvisioningJobUpdateInput) => (tenant: Made) =>
      prisma.provisioningJob.update({ where: { id: tenant.jobId }, data });
    const deployment = (data: Prisma.TenantDeploymentUpdateInput) => (tenant: Made) =>
      prisma.tenantDeployment.update({ where: { tenantId: tenant.id }, data });
    const row = (data: Prisma.TenantUpdateInput) => (tenant: Made) =>
      prisma.tenant.update({ where: { id: tenant.id }, data });
    const status = (value: ProvisioningJobStatus) => job({ status: value });
    const { notStopped, cancelRequested, live, goLiveRequested } = YESIM_ACCESS_MESSAGES;

    it.each<[string, (tenant: Made) => Promise<unknown>, string]>([
      ["a queued job", status("queued"), notStopped],
      ["a running job", status("running"), notStopped],
      ["a job that succeeded", status("succeeded"), notStopped],
      ["a job that was cancelled", status("cancelled"), notStopped],
      [
        "a job whose clean-up failed",
        job({ status: "failed", cancelRequestedAt: new Date() }),
        cancelRequested,
      ],
      [
        "a job that is being cancelled",
        job({ status: "queued", cancelRequestedAt: new Date() }),
        cancelRequested,
      ],
      ["a tenant that went live", deployment({ provisionedAt: new Date() }), live],
      ["an active tenant", row({ status: "active" }), live],
      ["a suspended tenant", row({ status: "suspended" }), live],
      [
        "after go-live was requested",
        deployment({ goLiveRequestedAt: new Date() }),
        goLiveRequested,
      ],
      ["a cancelled tenant", row({ status: "cancelled" }), TENANT_MESSAGES.closed],
      ["a deleted tenant", row({ deletedAt: new Date() }), TENANT_MESSAGES.closed],
    ])("for %s", async (_what, change, message) => {
      const tenant = await stoppedTenant();
      await change(tenant);
      const before = await stateOf(tenant);
      for (const reply of [await token(tenant), await login(tenant)]) {
        expect(reply.status).toBe(409);
        expect(errorOf(reply)).toEqual({ code: "conflict", message });
      }
      expect(await stateOf(tenant)).toEqual(before);
    });

    it("for a tenant without a job, and 404 for an unknown or badly formed id", async () => {
      const { id } = await prisma.tenant.create({
        data: {
          name: "Test",
          slug: `access${next()}`,
          ownerName: "Ann",
          ownerEmail: "ann@example.com",
          createdById: staff.owner.id,
        },
      });
      const made = { id, slug: "", jobId: "" };
      for (const reply of [await token(made), await login(made)]) {
        expect(errorOf(reply)).toEqual({ code: "conflict", message: YESIM_ACCESS_MESSAGES.noJob });
      }
      for (const unknown of [randomUUID(), "purple-walrus"]) {
        const reply = await token({ ...made, id: unknown });
        expect([reply.status, errorOf(reply).code]).toEqual([404, "not_found"]);
      }
    });
  });

  describe("then resume", () => {
    /** The real runner. Each step writes down its name and the secrets it would use. */
    async function run(tenant: Made): Promise<string[]> {
      const ran: string[] = [];
      const step = (key: string) => ({
        key,
        run: async () => {
          const { cdrSecretRef, tokenSecretRef } = await connectionOf(tenant);
          const login = await podman.readSecretValue(cdrSecretRef!);
          const used = [await podman.readSecretValue(tokenSecretRef), login];
          const isNew = used.map((value) =>
            [values.newToken, values.newPassword, values.key].includes(value!) ? "new" : "old",
          );
          ran.push(`${key}: ${isNew.join(" ")}`);
        },
      });
      const lock = { lost: new AbortController().signal, release: () => Promise.resolve() };
      const runner = new JobRunner(
        prisma,
        new QueueSender(queue),
        new AuditWriter(prisma),
        { tryLock: () => Promise.resolve(lock) },
        { create: { steps: STEPS.map(step), cleanUp: { run: () => Promise.resolve() } } },
        t.clock,
      );
      const never = new AbortController().signal;
      await runner.run(tenant.jobId, { stopping: never, giveUp: never });
      return ran;
    }

    it("works although the step is already pending, and the job uses the new login", async () => {
      const tenant = await stoppedTenant("verify_sftp");
      expect((await login(tenant)).status).toBe(200);
      expect((await resume(tenant)).status).toBe(202);
      expect(await run(tenant)).toEqual([
        "verify_sftp: old new",
        "create_database: old new",
        "deploy_runtime: old new",
        "bootstrap: old new",
      ]);
      expect((await statusesOf(tenant))[0]).toBe("succeeded");
    });

    it("after a late stop, it checks the new token first and skips what is still good", async () => {
      const tenant = await stoppedTenant("bootstrap", "failed");
      expect((await token(tenant)).status).toBe(200);
      expect((await login(tenant, withKey)).status).toBe(200);
      expect((await resume(tenant)).status).toBe(202);
      expect(await run(tenant)).toEqual([
        "verify_yesim_api: new new",
        "verify_sftp: new new",
        "deploy_runtime: new new",
        "bootstrap: new new",
      ]);
      expect((await statusesOf(tenant))[0]).toBe("succeeded");
    });
  });

  describe("at the same moment", () => {
    it("resume first: the replacement is refused", async () => {
      const tenant = await stoppedTenant();
      const waiting = await holdJob(tenant);
      const first = resume(tenant);
      await waiting.until(1);
      const second = login(tenant);
      await waiting.until(2);
      await waiting.release();
      expect((await first).status).toBe(202);
      expect(errorOf(await second)).toEqual({
        code: "conflict",
        message: YESIM_ACCESS_MESSAGES.notStopped,
      });
      expect(await secretOf(tenant, "sftp-password")).toBe(values.oldPassword);
    });

    it("resume between the two parts: resume is refused, and the replacement is done", async () => {
      const tenant = await stoppedTenant();
      betweenTheParts(() => expectResumeRefused(tenant, "the SFTP login"));
      expect((await login(tenant)).status).toBe(200);
      expect(await secretOf(tenant, "sftp-password")).toBe(values.newPassword);
      expect((await resume(tenant)).status).toBe(202);
    });

    it("cancel between the two parts: the replacement is refused", async () => {
      const tenant = await stoppedTenant();
      betweenTheParts(async () => expect((await cancel(tenant)).status).toBe(202));
      const reply = await login(tenant);
      expect([reply.status, errorOf(reply).message]).toEqual([
        409,
        YESIM_ACCESS_MESSAGES.cancelRequested,
      ]);
      expect(await secretOf(tenant, "sftp-password")).toBe(values.oldPassword);
    });

    it("the same kind again between the two parts: only the later one is stored", async () => {
      const tenant = await stoppedTenant();
      const early = newRequestId();
      betweenTheParts(async () => expect((await login(tenant, withKey)).status).toBe(200));
      const reply = await login(tenant, {}, "operator", early);
      expect([reply.status, errorOf(reply).message]).toEqual([
        409,
        YESIM_ACCESS_MESSAGES.newerRequest,
      ]);
      expect(purposesOf(tenant)).toEqual(["sftp-key", "yesim-token"]);
      expect(await actionsOf(early)).toEqual(["cdr_access.update_requested"]);
      expect(await pendingOf(tenant)).toEqual([]);
    });

    it("the same kind again between the two parts, and that one crashes: still unfinished", async () => {
      const tenant = await stoppedTenant();
      betweenTheParts(async () => {
        vi.spyOn(t.app.get(WorkerCallClient), "storeFormSecret").mockRejectedValueOnce(
          new Error("made up"),
        );
        expect((await login(tenant, withKey)).status).toBe(500);
      });
      expect((await login(tenant)).status).toBe(409);
      await expectResumeRefused(tenant, "the SFTP login");
    });

    it("resume while the worker stores it slowly: it waits, then uses the new login", async () => {
      const tenant = await stoppedTenant();
      const client = t.app.get(WorkerCallClient);
      const store = client.storeFormSecret.bind(client);
      let resumed: Promise<Reply> | undefined;
      vi.spyOn(client, "storeFormSecret").mockImplementationOnce(async (...call) => {
        resumed = resume(tenant);
        // Longer than a transaction may take by default.
        await new Promise((resolve) => setTimeout(resolve, 5_500));
        expect((await statusesOf(tenant))[0]).toBe("waiting_manual");
        return store(...call);
      });
      expect((await login(tenant)).status).toBe(200);
      expect((await resumed!).status).toBe(202);
      expect(await secretOf(tenant, "sftp-password")).toBe(values.newPassword);
      expect(await connectionOf(tenant)).toMatchObject({ cdrHost: "new.example.com" });
      expect((await statusesOf(tenant))[0]).toBe("queued");
    });

    it("two replacements: the database and Podman hold the same one", async () => {
      for (let round = 0; round < 8; round += 1) {
        const tenant = await stoppedTenant();
        const replies = await Promise.all([
          login(tenant, { ...withKey, sftpHost: "key.example.com" }),
          login(tenant, { sftpHost: "password.example.com" }),
          token(tenant),
        ]);
        const statuses = replies.map((reply) => reply.status);
        // The later request for a login always wins. The other one was done before it, or refused.
        expect(statuses[2]).toBe(200);
        expect([...new Set(statuses.slice(0, 2))].sort()).toContain(200);
        for (const status of statuses) expect([200, 409]).toContain(status);
        expect(await pendingOf(tenant)).toEqual([]);
        const { cdrHost, cdrSecretRef } = await connectionOf(tenant);
        const kind = cdrHost === "key.example.com" ? "sftp-key" : "sftp-password";
        expect(cdrSecretRef).toBe(`strata-${tenant.slug}-${kind}`);
        expect(purposesOf(tenant)).toEqual([kind, "yesim-token"]);
        expect(await secretOf(tenant, "yesim-token")).toBe(values.newToken);
        expect((await resume(tenant)).status).toBe(202);
      }
    });
  });

  describe("when something goes wrong", () => {
    /** Every step that must check the new secret is reset before anything is stored. */
    const CHECKED_AGAIN = ["waiting_manual", "done 1", "done 1", "pending 0"];
    const loginAsStored = (tenant: Made) => connectionOf(tenant).then((row) => row.cdrHost);

    it("a crash after requested, before it is stored: no resume until it is sent again", async () => {
      const tenant = await stoppedTenant();
      const requestId = newRequestId();
      betweenTheParts(() => Promise.reject(new Error("made up")));
      expect((await login(tenant, {}, "operator", requestId)).status).toBe(500);
      vi.restoreAllMocks();
      expect(await secretOf(tenant, "sftp-password")).toBe(values.oldPassword);
      expect(await loginAsStored(tenant)).toBe("old.example.com");
      expect((await statusesOf(tenant)).slice(0, 4)).toEqual(CHECKED_AGAIN);
      expect(await pendingOf(tenant)).toEqual(["login"]);
      expect(await actionsOf(requestId)).toEqual(["cdr_access.update_requested"]);
      await expectResumeRefused(tenant, "the SFTP login");

      expect((await login(tenant)).status).toBe(200);
      expect(await pendingOf(tenant)).toEqual([]);
      expect((await resume(tenant)).status).toBe(202);
    });

    it("a crash after it is stored: no resume until it is sent again", async () => {
      const tenant = await stoppedTenant();
      const requestId = newRequestId();
      const audit = t.app.get(AuditWriter);
      const append = audit.append.bind(audit);
      vi.spyOn(audit, "append").mockImplementation((tx, event) =>
        event.action.endsWith("_done")
          ? Promise.reject(new Error(`made up ${values.newPassword}`))
          : append(tx, event),
      );
      expect((await login(tenant, withKey, "operator", requestId)).status).toBe(500);
      vi.restoreAllMocks();
      // The new secret, but still the old details.
      expect(purposesOf(tenant)).toEqual(["sftp-key", "yesim-token"]);
      expect(await loginAsStored(tenant)).toBe("old.example.com");
      expect((await statusesOf(tenant)).slice(0, 4)).toEqual(CHECKED_AGAIN);
      expect(await actionsOf(requestId)).toEqual(["cdr_access.update_requested"]);
      await expectResumeRefused(tenant, "the SFTP login");

      expect((await login(tenant, withKey)).status).toBe(200);
      expect((await connectionOf(tenant)).cdrSecretRef).toBe(`strata-${tenant.slug}-sftp-key`);
      expect((await resume(tenant)).status).toBe(202);
    });

    /** Leaves a replacement unfinished, with the old secret still stored. */
    async function unfinished(tenant: Made, replace: (tenant: Made) => Promise<Reply>) {
      const client = t.app.get(WorkerCallClient);
      const spy = vi
        .spyOn(client, "storeFormSecret")
        .mockRejectedValueOnce(new WorkerCallError("worker_timeout"));
      const reply = await replace(tenant);
      spy.mockRestore();
      expect(reply.status).toBe(503);
      expect(errorOf(reply)).toEqual({
        code: "unavailable",
        message: YESIM_ACCESS_MESSAGES.notConfirmed,
      });
    }

    it.each([
      ["login", login, "the SFTP login", token],
      ["token", token, "the Yesim token", login],
    ] as const)(
      "an unfinished %s is not completed by the other kind",
      async (kind, first, text, second) => {
        const tenant = await stoppedTenant();
        await unfinished(tenant, (made) => first(made));
        await expectResumeRefused(tenant, text);
        expect((await second(tenant)).status).toBe(200);
        expect(await pendingOf(tenant)).toEqual([kind]);
        await expectResumeRefused(tenant, text);

        expect((await first(tenant)).status).toBe(200);
        expect(await pendingOf(tenant)).toEqual([]);
        expect((await resume(tenant)).status).toBe(202);
      },
    );

    it("both unfinished: the answer names both", async () => {
      const tenant = await stoppedTenant();
      await unfinished(tenant, (made) => token(made));
      await unfinished(tenant, (made) => login(made));
      await expectResumeRefused(tenant, "the Yesim token and the SFTP login");
    });

    it("input that is refused sets nothing", async () => {
      const tenant = await stoppedTenant();
      const requestId = newRequestId();
      const path = `/tenants/${tenant.id}`;
      const bad = [
        await login(tenant, { sftpHost: "10.0.0.1" }, "operator", requestId),
        await send("PUT", `${path}/yesim-token`, { yesimToken: "a b" }, "operator", requestId),
      ];
      expect(bad.map((reply) => reply.status)).toEqual([422, 422]);
      expect(await pendingOf(tenant)).toEqual([]);
      expect(await auditOf(requestId)).toEqual([]);
      expect((await resume(tenant)).status).toBe(202);
    });

    it("cancel works while one is unfinished, also when its clean-up must be tried again", async () => {
      const tenant = await stoppedTenant();
      await unfinished(tenant, (made) => login(made));
      expect((await cancel(tenant)).status).toBe(202);
      expect(await pendingOf(tenant)).toEqual(["login"]);

      // As the worker leaves it when the clean-up fails.
      await prisma.provisioningJob.update({
        where: { id: tenant.jobId },
        data: { status: "failed", currentStep: "clean_up" },
      });
      await prisma.provisioningJobStep.create({
        data: {
          provisioningJobId: tenant.jobId,
          stepKey: "clean_up",
          position: STEPS.length + 1,
          status: "failed",
          attempts: 3,
        },
      });
      expect((await resume(tenant)).status).toBe(202);
    });

    it("the worker is down: 503, the old one stays, and it must be sent again", async () => {
      const tenants = [await stoppedTenant(), await stoppedTenant()];
      const kinds = [
        [token, "the Yesim token"],
        [login, "the SFTP login"],
      ] as const;
      await server.onModuleDestroy();
      try {
        for (const [index, [replace, text]] of kinds.entries()) {
          const tenant = tenants[index]!;
          const reply = await replace(tenant);
          expect(reply.status).toBe(503);
          expect(errorOf(reply).message).toBe(YESIM_ACCESS_MESSAGES.notConfirmed);
          expect(await secretOf(tenant, "yesim-token")).toBe(values.oldToken);
          expect(await secretOf(tenant, "sftp-password")).toBe(values.oldPassword);
          expect(await loginAsStored(tenant)).toBe("old.example.com");
          await expectResumeRefused(tenant, text);
        }
      } finally {
        await startServer();
      }
      for (const [index, [replace]] of kinds.entries()) {
        expect((await replace(tenants[index]!)).status).toBe(200);
        expect((await resume(tenants[index]!)).status).toBe(202);
      }
    });
  });

  /** Does this after the first part is saved, and before the second begins. */
  function betweenTheParts(work: () => Promise<unknown>) {
    const transaction = prisma.$transaction.bind(prisma) as (
      ...args: unknown[]
    ) => Promise<unknown>;
    let calls = 0;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (...args: unknown[]) => {
      calls += 1;
      if (calls === 2) await work();
      return transaction(...args);
    }) as never);
  }

  /** Holds the lock on the job, so requests queue up in the order they arrive. */
  async function holdJob({ jobId }: Made) {
    await t.client.query("BEGIN");
    await t.client.query("SELECT 1 FROM provisioning_job WHERE id = $1 FOR UPDATE", [jobId]);
    return {
      release: () => t.client.query("COMMIT"),
      until: (count: number) =>
        vi.waitFor(
          async () => {
            const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`;
            expect(row!.waiting).toBe(count);
          },
          { timeout: 5_000, interval: 20 },
        ),
    };
  }

  // Last: it searches everything the tests above left behind.
  it("never puts a secret in the database, the queue, a log, an audit row or an answer", async () => {
    const { rows: tables } = await t.client.query<{ name: string }>(
      `SELECT format('%I.%I', table_schema, table_name) AS name FROM information_schema.tables
       WHERE table_schema IN ('public', 'pgboss') AND table_type = 'BASE TABLE'`,
    );
    let database = "";
    for (const { name } of tables) {
      const { rows } = await t.client.query<{ row: string }>(
        `SELECT x::text AS row FROM ${name} x`,
      );
      database += rows.map(({ row }) => row).join("\n");
    }
    // The search itself works: these are in there.
    expect(database).toContain("yesim_connection.cdr_access.update_done");
    expect(logs.text).toContain("Nothing was replaced");
    expect(answers).toContain("provisioningJobId");

    const { key, ...texts } = values;
    const lines = key.split("\n").filter((line) => line.length > 30 && !line.startsWith("-----"));
    const forms = [...Object.values(texts), ...lines].flatMap((value) => [
      value,
      encodeURIComponent(value),
      Buffer.from(value).toString("base64").replace(/=+$/, ""),
      Buffer.from(value).toString("hex"),
    ]);
    for (const [place, text] of Object.entries({ database, logs: logs.text, answers })) {
      for (const value of forms) {
        // Not toContain: a failure must not print everything.
        expect({ place, leaked: text.includes(value) }).toEqual({ place, leaked: false });
      }
    }
  });
});
