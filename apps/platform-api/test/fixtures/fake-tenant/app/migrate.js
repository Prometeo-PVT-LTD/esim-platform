// The user name in the database URL chooses what happens: it is the only input there is.
import { readFileSync } from "node:fs";
import { secretFiles } from "./check.js";

const url = readFileSync(process.env.DATABASE_URL_FILE, "utf8");
const user = new URL(url).username;

console.log(`files: ${secretFiles()}`);
console.log(`variables: ${Object.keys(process.env).filter((n) => /_FILE$|^SFTP|^TENANT/.test(n))}`);
if (user === "leaks") console.log(`connecting to ${url} with ${new URL(url).password}`);
if (user === "fails") {
  console.error("Migration failed: made-up reason");
  process.exit(1);
}
setTimeout(() => console.log("Schema version: 20261222000000_init"), user === "slow" ? 2000 : 0);
