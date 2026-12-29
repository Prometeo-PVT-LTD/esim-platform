import { parseArgs } from "node:util";
import { type Clock, systemClock } from "../../core/clock.js";
import { PrismaService } from "../../core/database/prisma.service.js";
import { loadSettings, StartupSettingsError } from "../../core/startup.js";
import { AuditWriter } from "../audit/audit-writer.js";
import { commandEvent } from "./auth-audit.js";
import { inviteStaff, createInvite, revokeOpenInvites, setupLink } from "./invites.js";
import { type NewStaff, newStaffSchema } from "./staff-rules.js";

export const CREATE_OWNER_EXIT = { done: 0, refused: 1, couldNotRun: 2 } as const;

export interface CommandOutput {
  out(line: string): void;
  err(line: string): void;
}

const CONSOLE: CommandOutput = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

const USAGE = [
  "Usage:",
  '  node dist/create-owner.js --email <email> --username <username> --name "<full name>"',
  "  node dist/create-owner.js --renew-link",
].join("\n");

/** Statuses that count as "an owner exists": everything but disabled. */
const LIVE_STATUSES = ["invited", "active", "locked"] as const;

/** Makes two runs at the same moment wait for each other, so only one owner is created. */
const OWNER_LOCK_SQL = "SELECT pg_advisory_xact_lock(4208810)::text AS locked";

export type OwnerResult = { ok: true; token: string } | { ok: false; problem: string };

type Db = Pick<PrismaService, "$transaction">;
type Audit = Pick<AuditWriter, "append">;

/**
 * Creates the first owner: invited, with a 24-hour invite (invited_by empty). Refused while
 * any owner is invited, active or locked. Audited as auth.owner.created (actor: system).
 */
export async function createOwner(
  prisma: Db,
  audit: Audit,
  staff: NewStaff,
  now: Date,
): Promise<OwnerResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(OWNER_LOCK_SQL);
      const role = await tx.platformRole.findUniqueOrThrow({ where: { code: "owner" } });
      const existing = await tx.platformUser.count({
        where: { roleId: role.id, status: { in: [...LIVE_STATUSES] } },
      });
      if (existing > 0) {
        return {
          ok: false,
          problem:
            "An owner already exists. If they never finished setting up, use --renew-link instead.",
        };
      }
      const { userId, token } = await inviteStaff(
        tx,
        { ...staff, roleId: role.id, invitedById: null },
        now,
      );
      await audit.append(tx, commandEvent("auth.owner.created", { userId }));
      return { ok: true, token };
    });
  } catch (error) {
    if (errorCode(error) === "P2002") {
      return { ok: false, problem: "That email or username is already used by a staff member." };
    }
    throw error;
  }
}

/**
 * A new setup link for the owner who never finished setting up: only when exactly one owner
 * is not disabled and that owner is still invited. Revokes their old link and clears an
 * unfinished password and 2FA secret, so setup starts again from the password step.
 */
export async function renewOwnerLink(prisma: Db, audit: Audit, now: Date): Promise<OwnerResult> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(OWNER_LOCK_SQL);
    const owners = await tx.platformUser.findMany({
      where: { role: { code: "owner" }, status: { in: [...LIVE_STATUSES] } },
      select: { id: true, email: true, status: true, roleId: true },
    });
    const [owner] = owners;
    if (owners.length !== 1 || !owner) {
      return {
        ok: false,
        problem:
          owners.length === 0
            ? "There is no owner yet. Create one with --email, --username and --name."
            : "There is more than one owner, so the link is not renewed here.",
      };
    }
    if (owner.status !== "invited") {
      return {
        ok: false,
        problem: "The owner has already finished setting up, so there is no link to renew.",
      };
    }
    const revokedInvites = await revokeOpenInvites(tx, owner.email, now);
    await tx.platformUser.update({
      where: { id: owner.id },
      data: { passwordHash: null, totpSecretEnc: null, totpLastUsedStep: null, updatedAt: now },
    });
    const token = await createInvite(
      tx,
      { email: owner.email, roleId: owner.roleId, invitedById: null },
      now,
    );
    await audit.append(
      tx,
      commandEvent("auth.owner.link_renewed", { userId: owner.id, revokedInvites }),
    );
    return { ok: true, token };
  });
}

type Parsed =
  { kind: "create"; staff: NewStaff } | { kind: "renew" } | { kind: "invalid"; problems: string[] };

/** Reads the command-line options. Never echoes their values back. */
export function parseCreateOwnerArgs(argv: string[]): Parsed {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        email: { type: "string" },
        username: { type: "string" },
        name: { type: "string" },
        "renew-link": { type: "boolean" },
      },
    }));
  } catch {
    return { kind: "invalid", problems: ["Unknown option, or an option is missing its value."] };
  }

  if (values["renew-link"]) {
    const others = ["email", "username", "name"].filter((key) => values[key] !== undefined);
    return others.length === 0
      ? { kind: "renew" }
      : { kind: "invalid", problems: ["--renew-link takes no other options."] };
  }

  const fields = ["email", "username", "name"] as const;
  const result = newStaffSchema.safeParse({
    email: values.email ?? "",
    username: values.username ?? "",
    name: values.name ?? "",
  });
  if (result.success) return { kind: "create", staff: result.data };
  // One problem per option, in order; "missing" when it was not given at all.
  const problems = fields.flatMap((field) => {
    if (values[field] === undefined) return [`--${field} is missing`];
    const issue = result.error.issues.find((item) => item.path[0] === field);
    return issue ? [`--${field} ${issue.message}`] : [];
  });
  return { kind: "invalid", problems };
}

/**
 * The create-owner command. Prints the setup link (the only place the token is ever shown)
 * and resolves with the process exit code: 0 done, 1 refused, 2 could not run.
 */
export async function runCreateOwner(
  argv: string[],
  env: NodeJS.ProcessEnv,
  output: CommandOutput = CONSOLE,
  clock: Clock = systemClock,
): Promise<number> {
  const parsed = parseCreateOwnerArgs(argv);
  if (parsed.kind === "invalid") {
    for (const problem of parsed.problems) output.err(problem);
    output.err(USAGE);
    return CREATE_OWNER_EXIT.refused;
  }

  let prisma: PrismaService | undefined;
  try {
    const settings = loadSettings(env);
    prisma = new PrismaService(await settings.secrets.get("DATABASE_URL"));
    const now = clock.now();
    const result =
      parsed.kind === "create"
        ? await createOwner(prisma, new AuditWriter(prisma), parsed.staff, now)
        : await renewOwnerLink(prisma, new AuditWriter(prisma), now);
    if (!result.ok) {
      output.err(result.problem);
      return CREATE_OWNER_EXIT.refused;
    }
    output.out(
      parsed.kind === "create"
        ? "Owner invited. Send them this setup link; it works once, for 24 hours:"
        : "New setup link (the old one no longer works); it works once, for 24 hours:",
    );
    output.out(setupLink(settings.config.ADMIN_APP_ORIGIN, result.token));
    return CREATE_OWNER_EXIT.done;
  } catch (error) {
    if (error instanceof StartupSettingsError) {
      output.err(`The command could not run.\n${error.message}`);
    } else {
      // The message is left out: it can hold the database address or a query's values.
      output.err(`The command could not run. Database error: ${errorCode(error)}`);
    }
    return CREATE_OWNER_EXIT.couldNotRun;
  } finally {
    await prisma?.$disconnect().catch(() => undefined);
  }
}

/** A short code such as ECONNREFUSED or P2002, or the error's class name. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : "unknown";
}
