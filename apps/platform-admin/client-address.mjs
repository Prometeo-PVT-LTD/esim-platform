// Decides which client address the admin app passes on to the platform API, and makes
// sure the browser cannot choose it. Plain JavaScript: server.mjs loads it in the
// container without a build step.
import http from "node:http";
import { BlockList, isIP } from "node:net";

/** Headers that can claim a client address. Incoming ones are always removed. */
const FORWARDING_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip"];

/**
 * Reads ADMIN_TRUSTED_PROXIES: IP addresses and CIDR ranges, comma-separated. Empty means
 * no proxy is trusted. Throws an Error that names the bad entries by position only.
 */
export function parseTrustedProxies(raw = "") {
  const list = new BlockList();
  const bad = [];
  const value = raw.trim();
  if (value === "") return list;
  value.split(",").forEach((entry, index) => {
    const [address = "", prefix, extra] = entry.trim().split("/");
    const family = isIP(address);
    const type = family === 4 ? "ipv4" : "ipv6";
    if (family === 0 || extra !== undefined) {
      bad.push(index + 1);
    } else if (prefix === undefined) {
      list.addAddress(address, type);
    } else if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)) {
      list.addSubnet(address, Number(prefix), type);
    } else {
      bad.push(index + 1);
    }
  });
  if (bad.length > 0) {
    const entries = bad.map((n) => `entry ${n}`).join(", ");
    throw new Error(
      `ADMIN_TRUSTED_PROXIES: ${entries} ${bad.length === 1 ? "is" : "are"} not an IP address or CIDR range`,
    );
  }
  return list;
}

/** "::ffff:203.0.113.9" (IPv4 seen through IPv6) becomes "203.0.113.9". */
function normalize(address) {
  if (!address) return undefined;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped ? mapped[1] : address;
}

function isTrusted(trusted, address) {
  const family = isIP(address);
  return family !== 0 && trusted.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The client's address. The connection's own address, unless the connection comes from a
 * trusted proxy: then the last address in X-Forwarded-For, which that proxy added itself.
 * Everything before it could have been written by the browser, so it is ignored.
 */
export function clientAddress(remoteAddress, forwardedFor, trusted) {
  const remote = normalize(remoteAddress);
  if (!remote || !isTrusted(trusted, remote)) return remote;
  const joined = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
  const last = normalize(
    joined
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .at(-1),
  );
  return last && isIP(last) ? last : remote;
}

/**
 * Removes every incoming forwarding header from the request and sets X-Forwarded-For to
 * the client's address, so whatever the browser sent never travels further.
 */
export function rewriteForwardingHeaders(req, trusted) {
  const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], trusted);
  for (const name of FORWARDING_HEADERS) delete req.headers[name];
  const raw = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (!FORWARDING_HEADERS.includes(req.rawHeaders[i].toLowerCase())) {
      raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
  }
  if (address) {
    req.headers["x-forwarded-for"] = address;
    raw.push("X-Forwarded-For", address);
  }
  req.rawHeaders = raw;
}

/**
 * Makes every HTTP server created after this call rewrite the forwarding headers before
 * any other code sees the request. Returns a function that undoes it (for tests).
 */
export function installClientAddressHook(trusted) {
  const original = http.createServer;
  http.createServer = function createServer(...args) {
    const server = original.apply(this, args);
    server.prependListener("request", (req) => rewriteForwardingHeaders(req, trusted));
    return server;
  };
  return () => {
    http.createServer = original;
  };
}
