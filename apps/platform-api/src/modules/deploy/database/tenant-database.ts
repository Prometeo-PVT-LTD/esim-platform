import { randomBytes } from "node:crypto";
import pg from "pg";
import { type DeployConfig, DeployNotConfiguredError } from "../../../core/config/deploy-config.js";
import { SecretNotFoundError, type TenantSecrets } from "../../secrets/podman-secret-store.js";
import { secretName } from "../../secrets/secret-names.js";
import type { TenantRef } from "../../secrets/tenant-ref.js";
import type { RemovalGuard } from "../removal-guard.js";
import { scramVerifier } from "./scram.js";

type Result = "created" | "updated" | "kept";

/** What createDatabase did. Safe to log: it holds the secret's name, never its value. */
export interface CreatedDatabase {
  readonly host: string;
  readonly port: number;
  /** The database's name, and also the name of its user. */
  readonly database: string;
  readonly secretName: string;
  /**
   * What happened to the db-url secret. After "updated", running containers have the old
   * one until they are recreated.
   */
  readonly secret: Result;
  readonly user: "created" | "kept";
  readonly databaseResult: "created" | "kept";
}

export interface DroppedDatabase {
  readonly database: string;
  /** False if there was nothing to remove. */
  readonly databaseRemoved: boolean;
  readonly userRemoved: boolean;
}

/** A problem with a tenant's database. Never includes SQL, a password or a URL. */
export class TenantDatabaseError extends Error {
  override readonly name: string = "TenantDatabaseError";

  constructor(action: string, resource: string, problem: string) {
    super(`Could not ${action} ${resource}: ${problem}`);
  }
}

/** A user or database has the right name but is not this tenant's, so it is left alone. */
export class TenantDatabaseOwnerError extends TenantDatabaseError {
  override readonly name = "TenantDatabaseOwnerError";
}

/** One connection to the tenant database server. */
export interface AdminConnection {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

/** Long enough for a large database to be dropped. */
const STATEMENT_TIMEOUT_MS = 60_000;

export async function connectAsAdmin(url: string): Promise<AdminConnection> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 10_000,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  // Without a listener, a connection that breaks between two queries ends the process.
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

const ident = pg.escapeIdentifier;
const literal = pg.escapeLiteral;

/**
 * Creates and drops a tenant's own database and user, both named tenant_<slug>.
 *
 * Postgres has no labels, so the user carries the tenant's id in its comment, written in
 * the same transaction that creates it. A database is the tenant's only if that user owns
 * it. Anything else with the same name is never changed.
 */
export class TenantDatabase {
  constructor(
    private readonly config: DeployConfig | null,
    private readonly secrets: TenantSecrets,
    private readonly guard: Pick<RemovalGuard, "check">,
    private readonly connect: (url: string) => Promise<AdminConnection> = connectAsAdmin,
  ) {}

  /**
   * Creates the db-url secret, the user and the database. Safe to repeat: it completes
   * whatever is missing and uses the password in the saved secret.
   */
  async create(tenant: TenantRef): Promise<CreatedDatabase> {
    const config = this.#config();
    const name = databaseName(tenant);

    return this.#withLock("create", tenant, async (db) => {
      // Before anything is written, so a name clash changes nothing at all.
      const before = await findOwned(db, "create", tenant);

      // The password is saved first. After a crash the next run finds it and uses it again.
      const { password, result: secret } = await this.#ensureSecret(tenant, config);

      const verifier = literal(scramVerifier(password));
      if (before.userExists) {
        await db.query(`ALTER ROLE ${ident(name)} LOGIN PASSWORD ${verifier}`);
      } else {
        await db.query("BEGIN");
        await db.query(`CREATE ROLE ${ident(name)} LOGIN PASSWORD ${verifier}`);
        await db.query(`COMMENT ON ROLE ${ident(name)} IS ${literal(ownerComment(tenant))}`);
        await db.query("COMMIT");
      }

      // Closed to everyone until the default access for all users is taken away.
      if (!before.databaseExists) {
        await db.query(
          `CREATE DATABASE ${ident(name)} OWNER ${ident(name)} TEMPLATE template0 ENCODING 'UTF8' ALLOW_CONNECTIONS false`,
        );
      }
      await db.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${ident(name)} FROM PUBLIC`);
      await db.query(`ALTER DATABASE ${ident(name)} ALLOW_CONNECTIONS true`);

      return {
        host: config.tenantDbHost,
        port: config.tenantDbPort,
        database: name,
        secretName: secretName(tenant, "db-url"),
        secret,
        user: before.userExists ? "kept" : "created",
        databaseResult: before.databaseExists ? "kept" : "created",
      };
    });
  }

  /**
   * Drops the database, closing its connections, and then the user. Refuses unless the
   * tenant never went live. Safe to repeat. The db-url secret is left to the clean-up.
   */
  async drop(tenant: TenantRef): Promise<DroppedDatabase> {
    this.#config();
    await this.guard.check(tenant);
    const name = databaseName(tenant);

    return this.#withLock("drop", tenant, async (db) => {
      const before = await findOwned(db, "drop", tenant);
      await db.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
      await db.query(`DROP ROLE IF EXISTS ${ident(name)}`);
      return {
        database: name,
        databaseRemoved: before.databaseExists,
        userRemoved: before.userExists,
      };
    });
  }

  #config(): DeployConfig {
    if (!this.config) throw new DeployNotConfiguredError();
    return this.config;
  }

  /** Connects, and lets only one action at a time work on this tenant's database. */
  async #withLock<T>(
    action: string,
    tenant: TenantRef,
    work: (db: AdminConnection) => Promise<T>,
  ): Promise<T> {
    const name = databaseName(tenant);
    let db: AdminConnection | undefined;
    try {
      db = await this.connect(this.#config().tenantDbAdminUrl());
      // Released when the connection closes, also after a crash.
      await db.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [name]);
      return await work(db);
    } catch (error) {
      throw safeError(error, action, `database ${name}`);
    } finally {
      await db?.end().catch(() => undefined);
    }
  }

  /** Makes sure the db-url secret exists and has the right address, and returns its password. */
  async #ensureSecret(
    tenant: TenantRef,
    config: DeployConfig,
  ): Promise<{ password: string; result: Result }> {
    const store = this.secrets.forTenant(tenant);
    const name = secretName(tenant, "db-url");
    const url = (password: string) =>
      `postgresql://${databaseName(tenant)}:${password}@${config.tenantDbHost}:${config.tenantDbPort}/${databaseName(tenant)}`;

    let saved: string;
    try {
      saved = await store.get(name);
    } catch (error) {
      if (!(error instanceof SecretNotFoundError)) throw error;
      const password = randomBytes(32).toString("base64url");
      await store.put(name, url(password));
      return { password, result: "created" };
    }

    const password = passwordIn(saved);
    if (password === null) {
      throw new TenantDatabaseError("read", `secret ${name}`, "it does not hold a usable URL");
    }
    if (saved === url(password)) return { password, result: "kept" };
    await store.rotate(name, url(password)); // the server's address changed
    return { password, result: "updated" };
  }
}

/** The name of a tenant's database and of its user. */
export function databaseName(tenant: TenantRef): string {
  return `tenant_${tenant.slug}`;
}

function ownerComment(tenant: TenantRef): string {
  return `strata.tenant-id=${tenant.id}`;
}

/** The password in a saved URL, if it is one we could have made. */
function passwordIn(url: string): string | null {
  try {
    const { password } = new URL(url);
    return /^[A-Za-z0-9_-]{32,}$/.test(password) ? password : null;
  } catch {
    return null;
  }
}

/** Looks up the user and the database. Refuses if either exists but is not this tenant's. */
async function findOwned(
  db: AdminConnection,
  action: string,
  tenant: TenantRef,
): Promise<{ userExists: boolean; databaseExists: boolean }> {
  const name = databaseName(tenant);
  const users = await db.query(
    "SELECT shobj_description(oid, 'pg_authid') AS comment FROM pg_roles WHERE rolname = $1",
    [name],
  );
  const databases = await db.query(
    "SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1",
    [name],
  );
  const [user] = users.rows;
  const [database] = databases.rows;
  if (user && user.comment !== ownerComment(tenant)) {
    const problem = "it is not marked as belonging to this tenant, so nothing was changed";
    throw new TenantDatabaseOwnerError(action, `user ${name}`, problem);
  }
  if (database && database.owner !== name) {
    const problem = "it belongs to another user, so nothing was changed";
    throw new TenantDatabaseOwnerError(action, `database ${name}`, problem);
  }
  return { userExists: user !== undefined, databaseExists: database !== undefined };
}

/**
 * Replaces an error from the database driver, which can hold SQL, with its code only, for
 * example "ECONNREFUSED" or Postgres error "55006". Our own errors are already safe.
 */
function safeError(error: unknown, action: string, resource: string): unknown {
  if (error instanceof pg.DatabaseError) {
    return new TenantDatabaseError(action, resource, `Postgres error ${error.code ?? "unknown"}`);
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string") {
    return new TenantDatabaseError(action, resource, `cannot reach the server (${code})`);
  }
  return error;
}
