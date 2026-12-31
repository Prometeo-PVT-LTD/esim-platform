import type { DynamicModule, INestApplication, Type } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import pg from "pg";
import { ApiModule } from "../../src/api.module.js";
import { CLOCK } from "../../src/core/clock.js";
import { Encryption } from "../../src/core/crypto/encryption.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { setupRequestId } from "../../src/core/request-id.js";
import { loadSettings } from "../../src/core/startup.js";
import { hashPassword } from "../../src/modules/auth/password.js";
import {
  newTotpSecret,
  totpCode,
  totpSecretContext,
  totpStep,
} from "../../src/modules/auth/totp.js";
import {
  WORKFLOW_STEPS,
  type WorkflowSteps,
} from "../../src/modules/provisioning/workflow-steps.js";
import { FakeClock } from "../fake-clock.js";
import { TempSecretFolder, TEST_VALUES, testSecretValues } from "../test-settings.js";
import { createTestDatabase, type TestDatabase } from "./test-database.js";

export interface StaffOptions {
  readonly status?: "invited" | "active" | "locked" | "disabled";
  readonly role?: "owner" | "operator" | "support" | "billing";
  readonly failedLoginCount?: number;
}

/** A made-up staff member, with what a test needs to sign in as them. */
export interface TestStaff {
  readonly id: string;
  readonly username: string;
  readonly name: string;
  readonly password: string;
  readonly secret: Buffer;
  /** The 2FA code for the fake clock's current time-step (plus `steps`). */
  code(steps?: number): string;
}

export interface Reply {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown>;
  /** The Set-Cookie headers, as sent. */
  readonly setCookies: string[];
  /** name -> value of the cookies set (an empty value means deleted). */
  readonly cookies: Record<string, string>;
}

export interface RequestOptions {
  readonly body?: unknown;
  /** Sent as X-Forwarded-For (127.0.0.1 is a trusted proxy unless env changes TRUSTED_PROXIES). */
  readonly ip?: string;
  /** Default: the admin app's address. null sends no Origin header. */
  readonly origin?: string | null;
  /** name -> value, sent as the Cookie header. */
  readonly cookies?: Record<string, string>;
  /** Sent as X-Request-Id, to find the audit rows of this request. */
  readonly requestId?: string;
  /** Any other headers, e.g. user-agent. */
  readonly headers?: Record<string, string>;
}

/** The admin app's address in these tests (TEST_VALUES.ADMIN_APP_ORIGIN). */
export const ADMIN_ORIGIN = "http://localhost:3100";

export interface AuthApp {
  readonly db: TestDatabase;
  readonly client: pg.Client;
  readonly clock: FakeClock;
  readonly app: INestApplication;
  request(method: string, path: string, options?: RequestOptions): Promise<Reply>;
  /** POST with a JSON body, from the admin app's origin. */
  post(path: string, body: unknown, options?: Omit<RequestOptions, "body">): Promise<Reply>;
  createStaff(options?: StaffOptions): Promise<TestStaff>;
  /** A full sign-in (password, then code) from this IP. Returns the cookies set. */
  signIn(staff: TestStaff, ip: string): Promise<Record<string, string>>;
  close(): Promise<void>;
}

export interface AuthAppOptions {
  /** Extra modules for this test only, such as sample routes. */
  readonly imports?: readonly (Type | DynamicModule)[];
  /** Settings that replace the test defaults, e.g. ADMIN_ALLOWED_IPS or TRUSTED_PROXIES. */
  readonly env?: Record<string, string>;
  /** The job types that can be created. Default: the real ones. */
  readonly workflowSteps?: WorkflowSteps;
}

let counter = 0;

/**
 * The real API on a throwaway database with a fake clock. 127.0.0.1 is a trusted proxy, so
 * each test can choose its client IP with X-Forwarded-For and keep its own IP limit.
 */
export async function startAuthApp(options: AuthAppOptions = {}): Promise<AuthApp> {
  const db = await createTestDatabase();
  const folder = new TempSecretFolder();
  const clock = new FakeClock();
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  const env = folder.writeAll({ ...testSecretValues(), DATABASE_URL_FILE: db.url });
  const settings = loadSettings({
    ...TEST_VALUES,
    TRUSTED_PROXIES: "127.0.0.1",
    ...options.env,
    ...env,
  });
  const builder = Test.createTestingModule({
    imports: [ApiModule.forRoot(settings), ...(options.imports ?? [])],
  })
    .overrideProvider(CLOCK)
    .useValue(clock);
  if (options.workflowSteps) {
    builder.overrideProvider(WORKFLOW_STEPS).useValue(options.workflowSteps);
  }
  const module = await builder.compile();
  const app = module.createNestApplication({ logger: false });
  setupRequestId(app);
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  const prisma = app.get(PrismaService);
  const encryption = app.get(Encryption);

  const request = async (method: string, path: string, options: RequestOptions = {}) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.requestId) headers["x-request-id"] = options.requestId;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.ip) headers["x-forwarded-for"] = options.ip;
    const origin = options.origin === undefined ? ADMIN_ORIGIN : options.origin;
    if (origin !== null) headers.origin = origin;
    if (options.cookies) {
      headers.cookie = Object.entries(options.cookies)
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");
    }
    const response = await fetch(`${url}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    const setCookies = response.headers.getSetCookie();
    const cookies: Record<string, string> = {};
    for (const line of setCookies) {
      const [pair = ""] = line.split(";");
      const index = pair.indexOf("=");
      cookies[pair.slice(0, index)] = pair.slice(index + 1);
    }
    return { status: response.status, text, body: parsed, setCookies, cookies };
  };

  return {
    db,
    client,
    clock,
    app,
    request,
    post: (path, body, options = {}) => request("POST", path, { ...options, body }),
    async createStaff(options = {}) {
      counter += 1;
      const username = `staff.${counter}`;
      const password = `made-up-password-${counter}`;
      const secret = newTotpSecret();
      const role = await prisma.platformRole.findUniqueOrThrow({
        where: { code: options.role ?? "operator" },
      });
      const user = await prisma.platformUser.create({
        data: {
          username,
          email: `${username}@example.com`,
          name: `Staff ${counter}`,
          passwordHash: await hashPassword(password),
          roleId: role.id,
          status: options.status ?? "active",
          failedLoginCount: options.failedLoginCount ?? 0,
        },
      });
      await prisma.platformUser.update({
        where: { id: user.id },
        data: {
          totpSecretEnc: encryption.encrypt(secret.toString("base64"), totpSecretContext(user.id)),
        },
      });
      return {
        id: user.id,
        username,
        name: user.name,
        password,
        secret,
        code: (steps = 0) => totpCode(secret, totpStep(clock.now()) + BigInt(steps)),
      };
    },
    async signIn(staff, ip) {
      const first = await request("POST", "/auth/sign-in", {
        ip,
        body: { username: staff.username, password: staff.password },
      });
      const done = await request("POST", "/auth/sign-in/code", {
        ip,
        body: { mfaToken: first.body.mfaToken, code: staff.code() },
      });
      if (done.status !== 200) throw new Error(`sign-in failed with ${done.status}`);
      return done.cookies;
    },
    async close() {
      await app.close();
      await client.end();
      folder.remove();
      await db.drop();
    },
  };
}
