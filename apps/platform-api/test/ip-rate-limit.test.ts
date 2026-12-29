import { describe, expect, it } from "vitest";
import { IP_LIMIT, IpRateLimit } from "../src/modules/auth/ip-rate-limit.js";
import { FakeClock } from "./fake-clock.js";

function failTimes(limit: IpRateLimit, ip: string, times: number): void {
  for (let i = 0; i < times; i += 1) limit.recordFailure(ip);
}

describe("IpRateLimit", () => {
  it("limits an IP at 20 failures in 15 minutes", () => {
    expect(IP_LIMIT).toEqual({ maxFailures: 20, windowMinutes: 15 });
    const limit = new IpRateLimit(new FakeClock());
    failTimes(limit, "192.0.2.1", 19);
    expect(limit.isLimited("192.0.2.1")).toBe(false);
    limit.recordFailure("192.0.2.1");
    expect(limit.isLimited("192.0.2.1")).toBe(true);
  });

  it("counts each IP separately", () => {
    const limit = new IpRateLimit(new FakeClock());
    failTimes(limit, "192.0.2.1", 20);
    expect(limit.isLimited("192.0.2.2")).toBe(false);
  });

  it("forgets failures older than 15 minutes", () => {
    const clock = new FakeClock();
    const limit = new IpRateLimit(clock);
    failTimes(limit, "192.0.2.1", 10);
    clock.advance({ minutes: 10 });
    failTimes(limit, "192.0.2.1", 10);
    expect(limit.isLimited("192.0.2.1")).toBe(true);
    clock.advance({ minutes: 5, seconds: 1 });
    expect(limit.isLimited("192.0.2.1")).toBe(false);
  });

  it("reports a refusal once per IP per 15 minutes", () => {
    const clock = new FakeClock();
    const limit = new IpRateLimit(clock);
    expect(limit.firstRefusalInWindow("192.0.2.1")).toBe(true);
    expect(limit.firstRefusalInWindow("192.0.2.1")).toBe(false);
    expect(limit.firstRefusalInWindow("192.0.2.2")).toBe(true);
    clock.advance({ minutes: 15 });
    expect(limit.firstRefusalInWindow("192.0.2.1")).toBe(true);
  });
});
