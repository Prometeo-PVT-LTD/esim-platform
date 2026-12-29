import { describe, expect, it } from "vitest";
import {
  IP_DENIED_AUDIT_MINUTES,
  IpDeniedMemory,
  OfficeIpList,
} from "../src/modules/auth/office-ip.js";

const OFFICE = ["203.0.113.10", "198.51.100.0/24", "2001:db8::/32"];
const T0 = new Date("2027-01-04T09:00:00.000Z");
const later = (minutes: number, ms = 0) => new Date(T0.getTime() + minutes * 60_000 + ms);

describe("OfficeIpList", () => {
  const list = new OfficeIpList({ APP_ENV: "production", ADMIN_ALLOWED_IPS: OFFICE });

  it("allows single addresses and addresses inside a range, IPv4 and IPv6", () => {
    expect(list.enabled).toBe(true);
    for (const ip of ["203.0.113.10", "198.51.100.1", "198.51.100.255", "2001:db8::7"]) {
      expect(list.allows(ip)).toBe(true);
    }
  });

  it("refuses everything else, and an unknown address", () => {
    for (const ip of ["203.0.113.11", "198.51.101.1", "2001:db9::1", "127.0.0.1", "unknown", ""]) {
      expect(list.allows(ip)).toBe(false);
    }
  });

  it("is off in development with an empty list", () => {
    const off = new OfficeIpList({ APP_ENV: "development", ADMIN_ALLOWED_IPS: [] });
    expect(off.enabled).toBe(false);
    expect(off.allows("192.0.2.1")).toBe(true);
    expect(off.allows("unknown")).toBe(true);
  });

  it("is on in development when a list is given", () => {
    const on = new OfficeIpList({ APP_ENV: "development", ADMIN_ALLOWED_IPS: ["192.0.2.1"] });
    expect(on.enabled).toBe(true);
    expect(on.allows("192.0.2.2")).toBe(false);
  });

  it("an empty list outside development refuses everyone (the config never allows it)", () => {
    const none = new OfficeIpList({ APP_ENV: "production", ADMIN_ALLOWED_IPS: [] });
    expect(none.enabled).toBe(true);
    expect(none.allows("192.0.2.1")).toBe(false);
  });
});

describe("IpDeniedMemory", () => {
  it(`audits an IP once per ${IP_DENIED_AUDIT_MINUTES} minutes`, () => {
    const memory = new IpDeniedMemory();
    expect(memory.shouldAudit("192.0.2.1", T0)).toBe(true);
    expect(memory.shouldAudit("192.0.2.1", later(1))).toBe(false);
    expect(memory.shouldAudit("192.0.2.1", later(IP_DENIED_AUDIT_MINUTES, -1))).toBe(false);
    expect(memory.shouldAudit("192.0.2.1", later(IP_DENIED_AUDIT_MINUTES))).toBe(true);
  });

  it("keeps each IP apart", () => {
    const memory = new IpDeniedMemory();
    expect(memory.shouldAudit("192.0.2.1", T0)).toBe(true);
    expect(memory.shouldAudit("192.0.2.2", T0)).toBe(true);
    expect(memory.shouldAudit("192.0.2.1", T0)).toBe(false);
  });

  it("never holds more than its limit; the oldest IP is forgotten and audited again", () => {
    const memory = new IpDeniedMemory(3);
    for (const [i, ip] of ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"].entries()) {
      expect(memory.shouldAudit(ip, later(0, i))).toBe(true);
    }
    expect(memory.size).toBe(3);
    expect(memory.shouldAudit("192.0.2.4", later(0, 10))).toBe(false);
    expect(memory.shouldAudit("192.0.2.1", later(0, 11))).toBe(true);
  });
});
