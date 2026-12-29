// Starts the admin app in the container. It is copied next to the server.js that
// `next build` (standalone) generates, and loads it unchanged: same port, same shutdown on
// SIGTERM. The only addition: each request's forwarding headers are replaced first (see
// client-address.mjs), so the platform API always gets the real client address.
// `next dev` does not use this file.
import { installClientAddressHook, parseTrustedProxies } from "./client-address.mjs";

let trusted;
try {
  trusted = parseTrustedProxies(process.env.ADMIN_TRUSTED_PROXIES);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

installClientAddressHook(trusted);
await import("./server.js");
