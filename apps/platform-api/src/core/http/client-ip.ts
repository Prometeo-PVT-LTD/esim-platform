import { BlockList, isIP } from "node:net";

/** "::ffff:203.0.113.9" (IPv4 seen through IPv6) becomes "203.0.113.9". */
function normalize(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped ? mapped[1] : address;
}

/**
 * The proxies whose X-Forwarded-For header may be believed (TRUSTED_PROXIES, already
 * checked by loadConfig). Build it once at startup.
 */
export function trustedProxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", prefix] = entry.split("/");
    const type = isIP(address) === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(prefix), type);
  }
  return list;
}

function isTrusted(list: BlockList, address: string): boolean {
  const family = isIP(address);
  return family !== 0 && list.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The client's IP address. X-Forwarded-For is read only when the connection comes from a
 * trusted proxy; then the right-most address that is not itself a trusted proxy is used
 * (anything further left could have been written by the client). With no trusted proxies,
 * the header is ignored completely. Returns "unknown" if there is no address at all.
 */
export function clientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  trusted: BlockList,
): string {
  const remote = normalize(remoteAddress);
  if (!remote) return "unknown";
  if (!isTrusted(trusted, remote)) return remote;

  const joined = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
  const hops = joined
    .split(",")
    .map((hop) => normalize(hop.trim()))
    .filter((hop): hop is string => Boolean(hop));
  let client = remote;
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i] as string;
    if (isIP(hop) === 0) break;
    client = hop;
    if (!isTrusted(trusted, hop)) break;
  }
  return client;
}
