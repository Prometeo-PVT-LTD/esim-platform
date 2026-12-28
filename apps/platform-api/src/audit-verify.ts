/**
 * The audit-verify command: node dist/audit-verify.js
 *
 * Checks the hash chain of the platform audit log and prints the latest hash. Exits with
 * 0 when the chain is good, 1 when it is broken and 2 when the check could not run.
 *
 * Needs only DATABASE_URL_FILE (the path of the file holding the database URL).
 */
import { loadLocalEnvFile } from "./core/config/local-env.js";
import { auditVerify } from "./modules/audit/audit-verify-command.js";

loadLocalEnvFile();
process.exitCode = await auditVerify(process.env.DATABASE_URL_FILE);
