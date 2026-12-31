import { BlockList, isIPv4, isIPv6 } from "node:net";

// Which servers staff may point the platform at, such as a tenant's SFTP server. Without this
// check the worker could be sent to its own network, databases and containers.

/** Every IPv4 range that is not on the public internet (IANA special-purpose registry). */
const NOT_PUBLIC_IPV4 = blockList("ipv4", [
  ["0.0.0.0", 8], // unspecified, "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, and the metadata service of cloud servers
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // old 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarks
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
]);

/**
 * All public IPv6 addresses are in here. Loopback, unspecified, private (fc00::/7), link-local,
 * multicast, and IPv4 written as ::ffff:a.b.c.d, ::a.b.c.d or 64:ff9b::a.b.c.d are not.
 */
const GLOBAL_IPV6 = blockList("ipv6", [["2000::", 3]]);
const NOT_PUBLIC_IPV6 = blockList("ipv6", [
  ["2001::", 23], // protocol assignments, and Teredo, which has an IPv4 address inside
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which has an IPv4 address inside
  ["3fff::", 20], // documentation
]);

/**
 * True only for an IP address on the public internet, IPv4 or IPv6. Anything else is false: a
 * name, and an address in an odd spelling such as 127.1, 2130706433 or 0x7f000001.
 *
 * A name can point anywhere, and somewhere else a moment later. So whoever connects must look
 * the name up, check every address with this, and connect to the address that was checked.
 */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !NOT_PUBLIC_IPV4.check(address, "ipv4");
  // A "%" names a network card of this machine (fe80::1%eth0).
  if (!isIPv6(address) || address.includes("%")) return false;
  return GLOBAL_IPV6.check(address, "ipv6") && !NOT_PUBLIC_IPV6.check(address, "ipv6");
}

/** At least two parts. The last one starts with a letter, so no spelling of a number fits. */
const FULL_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Endings that only mean something inside a network. "podman" is Podman's own DNS. */
const INTERNAL_ENDINGS = new Set([
  "arpa",
  "corp",
  "home",
  "internal",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "podman",
]);

/**
 * True for a public IPv4 address, or a lowercase name that can be on the public internet. Our
 * own services and containers (postgres, strata-acme-api) have names of one part, so they never
 * are. The name is not looked up: see isPublicAddress for what to do before connecting.
 */
export function isPublicHost(host: string): boolean {
  if (isIPv4(host)) return isPublicAddress(host);
  if (host.length > 253 || !FULL_NAME.test(host)) return false;
  return !INTERNAL_ENDINGS.has(host.slice(host.lastIndexOf(".") + 1));
}

function blockList(
  family: "ipv4" | "ipv6",
  ranges: readonly (readonly [address: string, prefix: number])[],
): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of ranges) list.addSubnet(address, prefix, family);
  return list;
}
