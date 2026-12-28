import { PrismaService } from "../../core/database/prisma.service.js";
import { readSecretFile } from "../../core/secrets/file-secret-store.js";
import { verifyAuditChain } from "./audit-chain.js";

export const AUDIT_VERIFY_EXIT = { good: 0, broken: 1, couldNotRun: 2 } as const;

export interface CommandOutput {
  out(line: string): void;
  err(line: string): void;
}

const CONSOLE: CommandOutput = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

const PROBLEMS = {
  link: "it does not follow the row before it (a row was removed, added, moved or changed)",
  content: "its values do not match its hash (the row was changed)",
} as const;

/**
 * The audit-verify command: checks the audit chain of the database whose URL is in
 * urlFile. Prints the latest hash, or which row is broken; never the details of a row,
 * and never the URL. Resolves with the process exit code.
 */
export async function auditVerify(
  urlFile: string | undefined,
  output: CommandOutput = CONSOLE,
): Promise<number> {
  const path = urlFile?.trim();
  const secret = path
    ? readSecretFile("DATABASE_URL_FILE", path)
    : { problem: "DATABASE_URL_FILE: missing" };
  if ("problem" in secret) {
    output.err(`The audit check could not run. ${secret.problem}`);
    return AUDIT_VERIFY_EXIT.couldNotRun;
  }

  let prisma: PrismaService | undefined;
  try {
    prisma = new PrismaService(secret.value);
    const result = await verifyAuditChain(prisma);
    if (!result.ok) {
      output.err(
        `Audit chain broken at row ${result.position}, id ${result.rowId}: ${PROBLEMS[result.problem]}`,
      );
      return AUDIT_VERIFY_EXIT.broken;
    }
    output.out(result.latestHash ?? "The audit log is empty.");
    return AUDIT_VERIFY_EXIT.good;
  } catch (error) {
    // The message is left out: it can hold the database address or a query's values.
    output.err(`The audit check could not run. Database error: ${errorCode(error)}`);
    return AUDIT_VERIFY_EXIT.couldNotRun;
  } finally {
    await prisma?.$disconnect().catch(() => undefined);
  }
}

/** A short code such as ECONNREFUSED or P2010, or the error's class name. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : "unknown";
}
