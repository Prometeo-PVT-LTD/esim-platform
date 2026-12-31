/**
 * Slugs no tenant can have: the slug becomes the tenant's address (<slug>.<our domain>), and
 * these are, or may become, addresses of our own.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "app",
  "hooks",
  "www",
  "mail",
  "status",
  "docs",
  "support",
  "platform",
  "auth",
  "login",
  "static",
  "assets",
  "cdn",
  "sftp",
  "smtp",
  "ftp",
  "staging",
  "dev",
  "test",
  "strata",
]);
