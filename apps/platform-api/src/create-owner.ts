/**
 * The create-owner command:
 *   node dist/create-owner.js --email <email> --username <username> --name "<full name>"
 *   node dist/create-owner.js --renew-link
 *
 * Creates the first platform owner (invited) and prints their setup link, or prints a new
 * link for an owner who never finished setting up. Exits with 0 when done, 1 when refused
 * and 2 when it could not run. Needs the same settings as the API.
 */
import { loadLocalEnvFile } from "./core/config/local-env.js";
import { runCreateOwner } from "./modules/auth/create-owner-command.js";

loadLocalEnvFile();
process.exitCode = await runCreateOwner(process.argv.slice(2), process.env);
