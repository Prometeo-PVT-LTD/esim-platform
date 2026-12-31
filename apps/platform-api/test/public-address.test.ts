import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPublicAddress, isPublicHost } from "../src/core/public-address.js";
import { RESERVED_SLUGS } from "../src/modules/tenants/reserved-slugs.js";

const PUBLIC_IPV4 = [
  "1.1.1.1",
  "8.8.8.8",
  // Just outside a range that is refused.
  "9.255.255.255",
  "11.0.0.0",
  "100.63.255.255",
  "100.128.0.0",
  "126.255.255.255",
  "128.0.0.0",
  "169.253.255.255",
  "169.255.0.0",
  "172.15.255.255",
  "172.32.0.0",
  "192.167.255.255",
  "192.169.0.0",
  "223.255.255.255",
];

const NOT_PUBLIC_IPV4 = [
  ["unspecified", "0.0.0.0"],
  ["this network", "0.255.255.255"],
  ["private 10/8", "10.0.0.0"],
  ["private 10/8", "10.255.255.255"],
  ["CGNAT", "100.64.0.0"],
  ["CGNAT", "100.127.255.255"],
  ["loopback", "127.0.0.1"],
  ["loopback", "127.255.255.255"],
  ["link-local", "169.254.0.0"],
  ["cloud metadata", "169.254.169.254"],
  ["private 172.16/12", "172.16.0.0"],
  ["private 172.16/12", "172.31.255.255"],
  ["private 192.168/16", "192.168.0.0"],
  ["private 192.168/16", "192.168.255.255"],
  ["documentation", "192.0.2.1"],
  ["benchmarks", "198.19.255.255"],
  ["multicast", "224.0.0.1"],
  ["multicast", "239.255.255.255"],
  ["reserved", "240.0.0.1"],
  ["broadcast", "255.255.255.255"],
] as const;

const NOT_PUBLIC_IPV6 = [
  ["unspecified", "::"],
  ["loopback", "::1"],
  ["loopback in full", "0:0:0:0:0:0:0:1"],
  ["private", "fc00::1"],
  ["private", "fdff:ffff::1"],
  ["link-local", "fe80::1"],
  ["link-local with a network card", "fe80::1%eth0"],
  ["public with a network card", "2606:4700:4700::1111%eth0"],
  ["old site-local", "fec0::1"],
  ["multicast", "ff02::1"],
  ["documentation", "2001:db8::1"],
  ["IPv4 inside, mapped", "::ffff:127.0.0.1"],
  ["IPv4 inside, mapped, in hex", "::ffff:7f00:1"],
  ["IPv4 inside, mapped, in capitals", "::FFFF:10.0.0.1"],
  ["IPv4 inside, mapped, a public one", "::ffff:8.8.8.8"],
  ["IPv4 inside, compatible", "::127.0.0.1"],
  ["IPv4 inside, NAT64", "64:ff9b::10.0.0.1"],
  ["IPv4 inside, private NAT64", "64:ff9b:1::10.0.0.1"],
  ["IPv4 inside, 6to4", "2002:7f00:1::1"],
  ["IPv4 inside, Teredo", "2001:0:7f00:1::1"],
] as const;

/** Programs that look up a name read each of these as a number, mostly 127.0.0.1. */
const ODD_SPELLINGS = [
  "127.1",
  "127.0.1",
  "2130706433",
  "017700000001",
  "0x7f000001",
  "0x7f.1",
  "0x7f.0.0.0x1",
  "0177.0.0.1",
  "127.0.0.01",
  "010.0.0.1",
  "127.0.0.1.",
  "1.1.1.1.",
  "256.256.256.256",
  "1.2.3.4.5",
  "0",
  "",
  " 1.1.1.1",
  "1.1.1.1\n",
  "1.1.1.1:22",
  "[::1]",
  "127。0。0。1",
];

describe("isPublicAddress", () => {
  it.each([...PUBLIC_IPV4, "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"])(
    "accepts %s",
    (address) => expect(isPublicAddress(address)).toBe(true),
  );

  it.each([...NOT_PUBLIC_IPV4, ...NOT_PUBLIC_IPV6])("refuses %s: %s", (_kind, address) =>
    expect(isPublicAddress(address)).toBe(false),
  );

  it.each(ODD_SPELLINGS)("refuses the spelling %j", (address) =>
    expect(isPublicAddress(address)).toBe(false),
  );

  it("refuses a name", () => expect(isPublicAddress("sftp.example.com")).toBe(false));
});

describe("isPublicHost", () => {
  it.each([
    ...PUBLIC_IPV4,
    "sftp.example.com",
    "sftp-1.eu.example.co.uk",
    "1.example.com",
    "xn--bcher-kva.example",
    "example.xn--p1ai",
  ])("accepts %s", (host) => expect(isPublicHost(host)).toBe(true));

  it.each([...NOT_PUBLIC_IPV4, ...NOT_PUBLIC_IPV6])("refuses %s: %s", (_kind, host) =>
    expect(isPublicHost(host)).toBe(false),
  );

  it.each(ODD_SPELLINGS)("refuses the spelling %j", (host) =>
    expect(isPublicHost(host)).toBe(false),
  );

  it.each([
    "localhost",
    "localhost.",
    "sftp.localhost",
    "localhost.localdomain",
    "sftp.example.com.",
    "sftp..example.com",
    ".example.com",
    "sftp",
    "sftp.local",
    "metadata.google.internal",
    "host.containers.internal",
    "host.docker.internal",
    "postgres.dns.podman",
    "1.0.0.127.in-addr.arpa",
    "sftp_1.example.com",
    "-sftp.example.com",
    "sftp.example.com:22",
    "user@example.com",
    "sftp://example.com",
    `${"a".repeat(64)}.example.com`,
    `${"a.".repeat(126)}example`,
  ])("refuses the name %s", (host) => expect(isPublicHost(host)).toBe(false));

  it("refuses our own services and containers", () => {
    const compose = readFileSync(new URL("../../../infra/compose.yaml", import.meta.url), "utf8");
    const services = compose
      .slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nsecrets:\n"))
      .matchAll(/^ {2}([a-z-]+):$/gm);
    const names = [...services].map(([, name]) => name!);
    expect(names).toContain("tenant-postgres");
    const containers = names.map((name) => `esim-platform_${name}_1`);
    const tenant = ["api", "worker", "web", "migrate"].map((part) => `strata-acme-${part}`);
    for (const name of [...names, ...containers, ...tenant]) {
      expect({ name, accepted: isPublicHost(name) }).toEqual({ name, accepted: false });
    }
  });
});

it("reserves exactly the slugs that were decided", () => {
  expect([...RESERVED_SLUGS].join(" ")).toBe(
    "admin api app hooks www mail status docs support platform auth login static assets cdn sftp smtp ftp staging dev test strata",
  );
});
