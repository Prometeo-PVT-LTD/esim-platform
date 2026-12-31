import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import type { LoggerService } from "@nestjs/common";
import ssh2 from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { QueueConnection } from "../../src/core/queue/queue-connection.js";
import { SSH_KEY_PROBLEMS } from "../../src/core/ssh-private-key.js";
import { AuditWriter } from "../../src/modules/audit/audit-writer.js";
import type { StaffPrincipal } from "../../src/modules/auth/current-staff.js";
import type { PlatformRole } from "../../src/modules/permissions/permission-codes.js";
import { INTERNAL_PLAN_CODE } from "../../src/modules/plans/internal-plan.js";
import { PodmanTenantSecrets } from "../../src/modules/secrets/podman-secret-store.js";
import { newTenantSchema } from "../../src/modules/tenants/new-tenant.schemas.js";
import {
  NEW_TENANT_MESSAGES,
  NewTenantService,
} from "../../src/modules/tenants/new-tenant.service.js";
import { RESERVED_SLUGS } from "../../src/modules/tenants/reserved-slugs.js";
import { WorkerCallClient } from "../../src/modules/worker-calls/worker-call-client.js";
import { FormSecretWriter } from "../../src/modules/worker-calls/worker/form-secret-writer.js";
import { WorkerCallServer } from "../../src/modules/worker-calls/worker/worker-call-server.js";
import { FakePodman } from "../fake-podman.js";
import { newEd25519Pem, newSshKey } from "../test-settings.js";
import { type AuthApp, type Reply, startAuthApp, type TestStaff } from "./auth-app.js";

// The real API and the worker's real side of the socket, on one real database. Only Podman is
// the fake. The "create" workflow has made-up steps, and nothing runs them.

type Jar = Record<string, string>;
const ROLES = ["owner", "operator", "support", "billing"] as const satisfies PlatformRole[];
const STEPS = ["first", "second"];

/** Made up. Every one that was sent is searched for at the end. */
const values = {
  token: "purple-walrus-picnic",
  password: "orange-badger & breakfast",
  key: `${newSshKey().trim()}\n`,
};

const phraseKey = ssh2.utils.generateKeyPairSync("ed25519", {
  cipher: "aes256-ctr",
  rounds: 16,
  passphrase: "purple walrus",
}).private;
const pkcs8Key = newEd25519Pem();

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
const newSlug = () => `newtenant${next()}`;

describe("POST /tenants", () => {
  let t: AuthApp;
  let prisma: PrismaService;
  let dir: string;
  let server: WorkerCallServer;
  let queue: QueueConnection;
  let planId: string;
  let internalPlanId: string;
  const podman = new FakePodman();
  const logs = new LogRecorder();
  /** Everything the API answered. */
  let answers = "";
  const staff = {} as Record<PlatformRole, TestStaff>;
  const jars = {} as Record<PlatformRole, Jar>;
  /** Signed in, without a 2FA code confirmed for this session. */
  let ownerWithoutMfa: Jar;

  const startServer = async () => {
    const audit = new AuditWriter(prisma);
    const writer = new FormSecretWriter(podman, new PodmanTenantSecrets(podman), prisma, audit);
    server = new WorkerCallServer(
      { socketPath: join(dir, "worker.sock"), key: () => callKey },
      writer,
    );
    await server.onModuleInit();
  };
  const callKey = randomBytes(32).toString("hex");

  beforeAll(async () => {
    dir = mkdtempSync("/tmp/new-tenant-"); // short: a socket's path may not be long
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
    for (const role of ROLES) {
      staff[role] = await t.createStaff({ role });
      jars[role] = await t.signIn(staff[role], `198.18.70.${next()}`);
    }
    const second = await t.createStaff({ role: "owner" });
    ownerWithoutMfa = await t.signIn(second, `198.18.70.${next()}`);
    t.clock.advance({ seconds: 30 });
    for (const role of ROLES) {
      const code = staff[role].code();
      const reply = await t.post("/auth/mfa", { code }, { cookies: jars[role] });
      if (reply.status >= 300) throw new Error(`/auth/mfa answered ${reply.status}`);
    }
    const plan = await prisma.subscriptionPlan.create({
      data: {
        code: "NEW_TENANT",
        name: "Starter",
        price: "199.5",
        billingInterval: "monthly",
        isolationTier: "dedicated_server",
        maxEsims: 500,
        apiAccess: true,
      },
    });
    planId = plan.id;
    const internal = await prisma.subscriptionPlan.findUniqueOrThrow({
      where: { code: INTERNAL_PLAN_CODE },
    });
    internalPlanId = internal.id;
  });

  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await server?.onModuleDestroy();
    await queue?.onModuleDestroy();
    await t?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const form = (changes: Record<string, unknown> = {}) => ({
    name: "Acme Mobile",
    slug: newSlug(),
    ownerName: "Ann Example",
    ownerEmail: "ann@example.com",
    planId,
    yesimToken: values.token,
    sftpHost: "sftp.example.com",
    sftpUsername: "acme",
    sftpPassword: values.password,
    ...changes,
  });

  async function send(
    body: object,
    as: PlatformRole | Jar | null = "operator",
    requestId = `new-tenant-${next()}`,
  ): Promise<Reply> {
    const cookies = typeof as === "string" ? jars[as] : (as ?? undefined);
    const reply = await t.post("/tenants", body, { cookies, requestId });
    answers += reply.text;
    return reply;
  }
  const errorOf = (reply: Reply) => reply.body.error as { code: string; message: string };
  const unavailable = (message: string) => ({ code: "unavailable", message });
  const conflict = (message: string) => ({ code: "conflict", message });

  const formsOf = (slug: string) =>
    prisma.tenantFormSubmission.findMany({ where: { slug }, orderBy: { createdAt: "asc" } });
  const tenantsOf = (slug: string) => prisma.tenant.count({ where: { slug } });
  const secretsOf = (slug: string) => podman.names().filter((n) => n.startsWith(`strata-${slug}-`));
  const ownerOf = async (name: string) =>
    (await podman.inspectSecret(name))?.labels["strata.tenant-id"];
  const auditOf = (requestId: string) =>
    prisma.platformAuditEvent.findMany({ where: { requestId }, orderBy: { createdAt: "asc" } });

  async function expectNothingSaved(slug: string) {
    expect(await formsOf(slug)).toEqual([]);
    expect(await tenantsOf(slug)).toBe(0);
    expect(secretsOf(slug)).toEqual([]);
  }

  // In order: until here no worker has created the queue.
  it("answers 503 and saves nothing while the queue is down", async () => {
    const body = form();
    const reply = await send(body);
    expect(reply.status).toBe(503);
    expect(errorOf(reply)).toEqual(unavailable(NEW_TENANT_MESSAGES.queueDown));
    await expectNothingSaved(body.slug);

    queue = new QueueConnection(t.db.url, "worker");
    await queue.ready();
    expect((await send(body)).status).toBe(201);
  });

  describe("a complete form", () => {
    it("creates the tenant with everything that belongs to it, and the job", async () => {
      const body = form({ name: "  Acme Mobile ", sftpHost: "SFTP.example.com" });
      const requestId = `new-tenant-${next()}`;
      const reply = await send(body, "operator", requestId);
      expect(reply.status).toBe(201);
      const { tenant, provisioningJobId } = reply.body as {
        tenant: Record<string, unknown> & { id: string };
        provisioningJobId: string;
      };
      const { slug } = body;
      expect(tenant).toMatchObject({
        name: "Acme Mobile",
        slug,
        status: "provisioning",
        ownerName: "Ann Example",
        ownerEmail: "ann@example.com",
        plan: { id: planId, code: "NEW_TENANT", subscriptionStatus: "active" },
        limits: { maxEsims: 500, maxUsers: null, apiAccess: true, isCustom: false },
        deployment: { status: "provisioning", provisionedAt: null },
        syncStatus: null,
      });
      expect(tenant.id[14]).toBe("7"); // UUIDv7: the list of tenants is sorted by it

      const saved = await prisma.tenant.findUniqueOrThrow({
        where: { id: tenant.id },
        include: { subscriptions: true, deployment: true, yesimConnection: true },
      });
      expect(saved.createdById).toBe(staff.operator.id);
      expect(saved.subscriptions).toMatchObject([{ status: "active", endsAt: null }]);
      expect(saved.subscriptions[0]!.priceOverride?.toFixed(2)).toBe("199.50");
      expect(saved.deployment).toMatchObject({ appDomain: `${slug}.localhost` });
      expect(saved.yesimConnection).toMatchObject({
        tokenSecretRef: `strata-${slug}-yesim-token`,
        cdrSecretRef: `strata-${slug}-sftp-password`,
        cdrHost: "sftp.example.com",
        sftpUsername: "acme",
        cdrFolder: null,
        yesimResellerId: null,
      });
      expect(await formsOf(slug)).toMatchObject([
        { tenantId: tenant.id, createdById: staff.operator.id, completedAt: expect.any(Date) },
      ]);

      expect(await podman.readSecretValue(`strata-${slug}-yesim-token`)).toBe(values.token);
      expect(await podman.readSecretValue(`strata-${slug}-sftp-password`)).toBe(values.password);
      expect(await ownerOf(`strata-${slug}-yesim-token`)).toBe(tenant.id);

      const steps = await prisma.provisioningJobStep.findMany({
        where: { provisioningJobId },
        orderBy: { position: "asc" },
      });
      expect(steps.map((step) => step.stepKey)).toEqual(STEPS);
      const { rows } = await t.client.query<{ data: unknown }>(
        "SELECT data FROM pgboss.job WHERE data->>'jobId' = $1",
        [provisioningJobId],
      );
      expect(rows).toEqual([{ data: { jobId: provisioningJobId } }]);

      const events = await auditOf(requestId);
      expect(events.map((event) => event.action)).toEqual(["provisioning.start", "tenant.create"]);
      expect(events[1]).toMatchObject({
        platformUserId: staff.operator.id,
        tenantId: tenant.id,
        details: {
          after: { name: "Acme Mobile", slug, sftpHost: "sftp.example.com" },
          plan: { id: planId, code: "NEW_TENANT", isInternal: false },
          jobId: provisioningJobId,
          stored: [
            { name: `strata-${slug}-yesim-token`, result: "created" },
            { name: `strata-${slug}-sftp-password`, result: "created" },
          ],
        },
      });
    });

    it("takes an SFTP key instead, with Windows line ends", async () => {
      const body = form({
        sftpPassword: undefined,
        sftpKey: ` ${values.key.replaceAll("\n", "\r\n")}\r\n`,
      });
      expect((await send(body)).status).toBe(201);
      expect(secretsOf(body.slug)).toEqual([
        `strata-${body.slug}-sftp-key`,
        `strata-${body.slug}-yesim-token`,
      ]);
      expect(await podman.readSecretValue(`strata-${body.slug}-sftp-key`)).toBe(values.key);
    });

    it("can use the slug of a cancelled tenant that gave it back", async () => {
      const body = form();
      const first = (await send(body)).body.tenant as { id: string };
      const change = (data: object) => prisma.tenant.update({ where: { id: first.id }, data });
      await change({ status: "cancelled" });
      expect((await send(body)).status).toBe(409);

      // What the cancel clean-up will do.
      for (const name of secretsOf(body.slug)) await podman.removeSecret(name);
      await prisma.tenantDeployment.update({
        where: { tenantId: first.id },
        data: { appDomain: null },
      });
      await change({ slugReleasedAt: new Date() });
      expect((await send(body)).status).toBe(201);
    });
  });

  describe("a wrong form", () => {
    it.each([
      ["both SFTP logins", { sftpKey: values.key }, ""],
      ["no SFTP login", { sftpPassword: undefined }, ""],
      ["a slug with a dash", { slug: "ac-me" }, "slug"],
      ["a slug that starts with a digit", { slug: "1acme" }, "slug"],
      ["no owner name", { ownerName: undefined }, "ownerName"],
      ["a wrong email", { ownerEmail: "ann" }, "ownerEmail"],
      ["a token with a space", { yesimToken: "purple walrus" }, "yesimToken"],
      ["an empty password", { sftpPassword: "  " }, "sftpPassword"],
      ["a public key", { sftpPassword: undefined, sftpKey: "ssh-ed25519 AAAA" }, "sftpKey"],
      ["a host with a port", { sftpHost: "sftp.example.com:22" }, "sftpHost"],
      ["a host that is a URL", { sftpHost: "sftp://sftp.example.com" }, "sftpHost"],
      ["a plan that does not exist", { planId: "00000000-0000-4000-8000-000000000000" }, "planId"],
    ])("is refused: %s", async (_what, change, path) => {
      const body = form(change);
      const reply = await send(body);
      expect(reply.status).toBe(422);
      expect(errorOf(reply)).toMatchObject({
        code: "invalid_input",
        details: { problems: [{ path }] },
      });
      if (!("slug" in change)) await expectNothingSaved(body.slug);
    });

    it.each([...RESERVED_SLUGS])("is refused: the reserved slug %s", async (slug) => {
      const reply = await send(form({ slug }));
      expect(reply.status).toBe(422);
      expect(errorOf(reply)).toMatchObject({
        details: {
          problems: [{ path: "slug", message: "This slug is reserved and cannot be used" }],
        },
      });
      await expectNothingSaved(slug);
    });

    // Every kind of address is in test/public-address.test.ts.
    it.each([
      "127.0.0.1",
      "127.1",
      "2130706433",
      "0x7f000001",
      "169.254.169.254",
      "::ffff:127.0.0.1",
      "localhost",
      "LOCALHOST.",
      "sftp.example.com.",
      "tenant-postgres",
      "strata-acme-api",
    ])("is refused: the SFTP host %s, which the answer does not repeat", async (sftpHost) => {
      const body = form({ sftpHost });
      const reply = await send(body);
      expect(reply.status).toBe(422);
      expect(errorOf(reply)).toMatchObject({
        details: {
          problems: [{ path: "sftpHost", message: expect.stringContaining("public internet") }],
        },
      });
      expect(reply.body.error).not.toHaveProperty("details.problems.1");
      if (sftpHost !== "sftp.example.com.") expect(reply.text).not.toContain(sftpHost);
      await expectNothingSaved(body.slug);
    });

    it("is refused: a port, because it is always 22", async () => {
      const body = form({ sftpPort: 22 });
      expect((await send(body)).status).toBe(422);
      await expectNothingSaved(body.slug);
    });

    it.each([
      ["with a passphrase", () => phraseKey, SSH_KEY_PROBLEMS.passphrase],
      ["in another format", () => pkcs8Key, SSH_KEY_PROBLEMS.wrongFormat],
      ["cut off", () => values.key.slice(0, 200), SSH_KEY_PROBLEMS.notAKey],
      ["twice", () => values.key + values.key, SSH_KEY_PROBLEMS.twoKeys],
    ])("is refused: an SFTP key %s, with exactly this answer", async (_what, key, message) => {
      const body = form({ sftpPassword: undefined, sftpKey: key() });
      const reply = await send(body);
      expect(reply.status).toBe(422);
      expect(reply.body).toEqual({
        error: {
          code: "invalid_input",
          message: "The request body is not valid",
          details: { problems: [{ path: "sftpKey", message }] },
        },
      });
      await expectNothingSaved(body.slug);
    });

    it.each(["cdrFolder", "tenantImageVersion", "maxEsims", "limits", "status", "notes"])(
      "is refused: the unknown field %s",
      async (field) => {
        const body = form({ [field]: "1" });
        const reply = await send(body);
        expect(reply.status).toBe(422);
        expect(errorOf(reply)).toMatchObject({
          details: { problems: [{ path: "", message: "Unknown field" }] },
        });
        await expectNothingSaved(body.slug);
      },
    );
  });

  describe("who may create a tenant", () => {
    it.each(["support", "billing"] as const)("not %s", async (role) => {
      const body = form();
      const reply = await send(body, role);
      expect([reply.status, errorOf(reply).code]).toEqual([403, "forbidden"]);
      await expectNothingSaved(body.slug);
    });

    it("nobody who is not signed in", async () => {
      expect((await send(form(), null)).status).toBe(401);
    });

    it("an owner only with a fresh 2FA code, whatever the plan", async () => {
      for (const id of [planId, internalPlanId]) {
        const body = form({ planId: id });
        const reply = await send(body, ownerWithoutMfa);
        expect([reply.status, errorOf(reply).code]).toEqual([403, "mfa_required"]);
        await expectNothingSaved(body.slug);
      }
    });

    describe("both permissions are needed", () => {
      const change = async (sql: string, code: string) => {
        const { rowCount } = await t.client.query(sql, [code]);
        expect(rowCount).toBe(1);
      };
      const REVOKE = `DELETE FROM platform_role_permission
        WHERE role_id = (SELECT id FROM platform_role WHERE code = 'operator')
          AND permission_id = (SELECT id FROM platform_permission WHERE code = $1)`;
      const GRANT = `INSERT INTO platform_role_permission (role_id, permission_id)
        SELECT r.id, p.id FROM platform_role r, platform_permission p
        WHERE r.code = 'operator' AND p.code = $1`;

      it.each([
        ["tenant.create", "yesim_connection.create"],
        ["yesim_connection.create", "tenant.create"],
      ])("a role with only %s is refused, and audited", async (_held, missing) => {
        const body = form();
        const requestId = `new-tenant-${next()}`;
        await change(REVOKE, missing);
        try {
          const reply = await send(body, "operator", requestId);
          expect([reply.status, errorOf(reply).code]).toEqual([403, "forbidden"]);
        } finally {
          await change(GRANT, missing);
        }
        await expectNothingSaved(body.slug);
        const events = await auditOf(requestId);
        // The same row, whether the guard or the service refused.
        expect(events).toMatchObject([
          { action: "permission.denied", platformUserId: staff.operator.id, tenantId: null },
        ]);
        expect(events[0]!.details).toEqual({
          permission: missing,
          method: "POST",
          route: "/tenants",
          actor: "staff",
          ip: "127.0.0.1",
          userAgent: "node",
        });
        expect((await send(body)).status).toBe(201);
      });

      // Over HTTP the guard asks first, because tenant.create is marked MFA too.
      it("the second one needs a fresh 2FA code by itself, and that is not audited", async () => {
        const body = form();
        const event = vi.fn();
        const old = new Date(t.clock.now().getTime() - 5 * 60_000 - 1);
        for (const mfaVerifiedAt of [null, old]) {
          const principal: StaffPrincipal = {
            userId: staff.operator.id,
            sessionId: "00000000-0000-4000-8000-000000000000",
            role: "operator",
            permissions: new Set(["tenant.create", "yesim_connection.create"]),
            mfaVerifiedAt,
          };
          const create = t.app
            .get(NewTenantService)
            .create(newTenantSchema.parse(body), principal, "made-up", event);
          await expect(create).rejects.toMatchObject({
            response: { error: { code: "mfa_required" } },
          });
        }
        expect(event).not.toHaveBeenCalled();
        await expectNothingSaved(body.slug);
      });
    });

    it("an owner with the normal plan", async () => {
      expect((await send(form(), "owner")).status).toBe(201);
    });
  });

  describe("the plan", () => {
    it("internal: for an owner, and the audit row says so", async () => {
      const requestId = `new-tenant-${next()}`;
      const reply = await send(form({ planId: internalPlanId }), "owner", requestId);
      expect(reply.status).toBe(201);
      expect(reply.body.tenant).toMatchObject({
        plan: { code: INTERNAL_PLAN_CODE },
        limits: { maxEsims: null },
      });
      expect((await auditOf(requestId)).at(-1)!.details).toMatchObject({
        plan: { id: internalPlanId, code: INTERNAL_PLAN_CODE, isInternal: true },
      });
    });

    it("internal: refused for an operator, and audited", async () => {
      const body = form({ planId: internalPlanId });
      const requestId = `new-tenant-${next()}`;
      const reply = await send(body, "operator", requestId);
      expect([reply.status, errorOf(reply).code]).toEqual([403, "forbidden"]);
      await expectNothingSaved(body.slug);
      expect(await auditOf(requestId)).toMatchObject([
        {
          action: "permission.denied",
          platformUserId: staff.operator.id,
          details: { permission: "plan.internal.assign", route: "/tenants" },
        },
      ]);
    });

    const retiredPlan = () =>
      prisma.subscriptionPlan.create({
        data: {
          code: `RETIRED_${next()}`,
          name: "Old",
          price: "1",
          billingInterval: "monthly",
          isolationTier: "dedicated_server",
          status: "retired",
        },
      });

    it.each(["owner", "operator"] as const)("any other retired one: refused for %s", async (as) => {
      const body = form({ planId: (await retiredPlan()).id });
      const reply = await send(body, as);
      expect(reply.status).toBe(409);
      expect(errorOf(reply)).toEqual(conflict(NEW_TENANT_MESSAGES.planRetired));
      await expectNothingSaved(body.slug);
    });

    it("retired while the worker stores the secrets: refused, and no tenant is left", async () => {
      const plan = await prisma.subscriptionPlan.update({
        where: { id: (await retiredPlan()).id },
        data: { status: "active" },
      });
      const client = t.app.get(WorkerCallClient);
      const store = client.storeFormSecret.bind(client);
      vi.spyOn(client, "storeFormSecret").mockImplementationOnce(async (...call) => {
        await prisma.subscriptionPlan.update({
          where: { id: plan.id },
          data: { status: "retired" },
        });
        return store(...call);
      });
      const body = form({ planId: plan.id });
      const reply = await send(body);
      expect(errorOf(reply)).toEqual(conflict(NEW_TENANT_MESSAGES.planRetired));
      expect(await tenantsOf(body.slug)).toBe(0);
    });
  });

  describe("when something goes wrong", () => {
    it("the same slug twice at once: one tenant, and the other gets 409", async () => {
      const calls = vi.spyOn(t.app.get(WorkerCallClient), "storeFormSecret");
      const slug = newSlug();
      const replies = await Promise.all([send(form({ slug })), send(form({ slug }), "owner")]);
      expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
      const [won, lost] = replies[0].status === 201 ? replies : [replies[1], replies[0]];
      expect(errorOf(lost)).toEqual(conflict(NEW_TENANT_MESSAGES.slugTaken));

      expect(await tenantsOf(slug)).toBe(1);
      const { id } = won.body.tenant as { id: string };
      expect(secretsOf(slug)).toHaveLength(2);
      for (const name of secretsOf(slug)) expect(await ownerOf(name)).toBe(id);
      expect(calls).toHaveBeenCalledTimes(2); // the one that lost never called the worker
      expect((await formsOf(slug)).filter((row) => row.completedAt)).toMatchObject([
        { tenantId: id },
      ]);
    });

    it("the worker is down: 503, only the form is recorded, and it works later", async () => {
      await server.onModuleDestroy();
      const body = form();
      const reply = await send(body);
      expect(reply.status).toBe(503);
      expect(errorOf(reply)).toEqual(unavailable(NEW_TENANT_MESSAGES.workerDown));
      expect(await formsOf(body.slug)).toMatchObject([{ completedAt: null }]);
      expect(await tenantsOf(body.slug)).toBe(0);
      expect(secretsOf(body.slug)).toEqual([]);

      await startServer();
      expect((await send(body)).status).toBe(201);
    });

    it("the save fails after the worker answered: nothing is left but the secrets, and the form can be sent again", async () => {
      const body = form();
      const append = vi
        .spyOn(t.app.get(AuditWriter), "append")
        .mockRejectedValueOnce(new Error(`made up ${values.token}`));
      const failed = await send(body);
      expect(append).toHaveBeenCalled();
      expect([failed.status, errorOf(failed).code]).toEqual([500, "internal_error"]);
      expect(await tenantsOf(body.slug)).toBe(0);
      const [first] = await formsOf(body.slug);
      expect(first!.completedAt).toBeNull();
      expect(secretsOf(body.slug)).toHaveLength(2);
      for (const name of secretsOf(body.slug)) expect(await ownerOf(name)).toBe(first!.tenantId);
      for (const [table, column] of [
        ["tenant_limit", "tenant_id"],
        ["tenant_subscription", "tenant_id"],
        ["tenant_deployment", "tenant_id"],
        ["yesim_connection", "tenant_id"],
        ["provisioning_job", "tenant_id"],
      ]) {
        const { rowCount } = await t.client.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [
          first!.tenantId,
        ]);
        expect(rowCount).toBe(0);
      }

      // Again, now with a key: the password of the first try must go too.
      const requestId = `new-tenant-${next()}`;
      const again = { ...body, sftpPassword: undefined, sftpKey: values.key };
      const reply = await send(again, "operator", requestId);
      expect(reply.status).toBe(201);
      const { id } = reply.body.tenant as { id: string };
      expect(id).not.toBe(first!.tenantId);
      expect(secretsOf(body.slug)).toEqual([
        `strata-${body.slug}-sftp-key`,
        `strata-${body.slug}-yesim-token`,
      ]);
      for (const name of secretsOf(body.slug)) expect(await ownerOf(name)).toBe(id);
      expect((await auditOf(requestId)).map((event) => event.action)).toEqual([
        "secret.orphan_replaced",
        "secret.orphan_replaced",
        "provisioning.start",
        "tenant.create",
      ]);
    });

    it("containers with this slug are still there: 409", async () => {
      const body = form();
      vi.spyOn(t.app.get(AuditWriter), "append").mockRejectedValueOnce(new Error("made up"));
      await send(body);
      podman.plant(`strata-${body.slug}-api`, {}, "exited");
      const reply = await send(body);
      expect(reply.status).toBe(409);
      expect(errorOf(reply)).toEqual(conflict(NEW_TENANT_MESSAGES.secretConflict));
      expect(await tenantsOf(body.slug)).toBe(0);
    });
  });

  // Last: it searches everything the tests above left behind.
  it("never puts a secret in the database, the queue, a log, an audit row or an answer", async () => {
    const { rows: tables } = await t.client.query<{ name: string }>(
      `SELECT format('%I.%I', table_schema, table_name) AS name FROM information_schema.tables
       WHERE table_schema IN ('public', 'pgboss') AND table_type = 'BASE TABLE'`,
    );
    expect(tables.length).toBeGreaterThan(20);
    let database = "";
    for (const { name } of tables) {
      const { rows } = await t.client.query<{ row: string }>(
        `SELECT x::text AS row FROM ${name} x`,
      );
      database += rows.map(({ row }) => row).join("\n");
    }
    const places = { database, logs: logs.text, answers };
    // The search itself works: these are in there.
    expect(database).toContain("strata-newtenant");
    expect(logs.text).toContain("strata-newtenant");
    expect(answers).toContain("Acme Mobile");

    const keyLines = [values.key, phraseKey, pkcs8Key]
      .flatMap((key) => key.split("\n"))
      // Not the BEGIN and END lines, nor an end so short that it could be anywhere.
      .filter((line) => line.length > 30 && !line.startsWith("-----"));
    const forms = [values.token, values.password, ...keyLines].flatMap((value) => [
      value,
      encodeURIComponent(value),
      Buffer.from(value).toString("base64").replace(/=+$/, ""),
      Buffer.from(value).toString("hex"),
    ]);
    for (const [place, text] of Object.entries(places)) {
      for (const value of forms) {
        // Not toContain: a failure must not print everything.
        expect({ place, leaked: text.includes(value) }).toEqual({ place, leaked: false });
      }
    }
  });
});

describe("POST /tenants on a server that is not ready for it", () => {
  let t: AuthApp;
  let jar: Jar;

  // As it is until part 2: no "create" workflow, although everything else is there.
  beforeAll(async () => {
    const dir = mkdtempSync("/tmp/new-tenant-");
    writeFileSync(join(dir, "call_file"), "ab".repeat(32));
    t = await startAuthApp({
      env: {
        WORKER_CALL_SOCKET: join(dir, "worker.sock"),
        WORKER_CALL_KEY_FILE: join(dir, "call_file"),
        TENANT_BASE_DOMAIN: "localhost",
      },
    });
    rmSync(dir, { recursive: true });
    const owner = await t.createStaff({ role: "owner" });
    jar = await t.signIn(owner, "198.18.71.1");
    t.clock.advance({ seconds: 30 });
    await t.post("/auth/mfa", { code: owner.code() }, { cookies: jar });
  });
  afterAll(() => t?.close());

  it("answers 503 before anything is saved", async () => {
    const prisma = t.app.get(PrismaService);
    const plan = await prisma.subscriptionPlan.findFirstOrThrow({ where: { isInternal: true } });
    const reply = await t.post(
      "/tenants",
      {
        name: "Acme",
        slug: "acme",
        ownerName: "Ann",
        ownerEmail: "ann@example.com",
        planId: plan.id,
        yesimToken: values.token,
        sftpHost: "sftp.example.com",
        sftpUsername: "acme",
        sftpPassword: values.password,
      },
      { cookies: jar },
    );
    expect(reply.status).toBe(503);
    expect(reply.body.error).toEqual({
      code: "unavailable",
      message: NEW_TENANT_MESSAGES.notSetUp,
    });
    expect(await prisma.tenantFormSubmission.count()).toBe(0);
    expect(await prisma.tenant.count()).toBe(0);
  });
});
