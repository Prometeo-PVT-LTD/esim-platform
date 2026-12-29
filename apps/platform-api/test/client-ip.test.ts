import { describe, expect, it } from "vitest";
import { clientIp, trustedProxyList } from "../src/core/http/client-ip.js";

const NONE = trustedProxyList([]);
const ADMIN = trustedProxyList(["10.213.0.10"]);

describe("clientIp", () => {
  it("without trusted proxies, ignores X-Forwarded-For completely", () => {
    expect(clientIp("192.0.2.7", "203.0.113.66", NONE)).toBe("192.0.2.7");
    expect(clientIp("10.213.0.10", "203.0.113.66", NONE)).toBe("10.213.0.10");
  });

  it("ignores the header from an address that is not a trusted proxy", () => {
    expect(clientIp("192.0.2.7", "203.0.113.66", ADMIN)).toBe("192.0.2.7");
  });

  it("from a trusted proxy, uses the address it passed on", () => {
    expect(clientIp("10.213.0.10", "198.51.100.9", ADMIN)).toBe("198.51.100.9");
  });

  it("takes the right-most address that is not a trusted proxy", () => {
    const chain = trustedProxyList(["10.213.0.10", "10.0.0.0/8"]);
    expect(clientIp("10.213.0.10", "203.0.113.66, 198.51.100.9, 10.1.1.1", chain)).toBe(
      "198.51.100.9",
    );
    expect(clientIp("10.213.0.10", ["203.0.113.66", "198.51.100.9"], chain)).toBe("198.51.100.9");
  });

  it("stops at a value that is not an address", () => {
    expect(clientIp("10.213.0.10", "198.51.100.9, unknown", ADMIN)).toBe("10.213.0.10");
  });

  it("falls back to the proxy itself when it sent no header", () => {
    expect(clientIp("10.213.0.10", undefined, ADMIN)).toBe("10.213.0.10");
  });

  it("handles IPv6 and IPv4 seen through IPv6", () => {
    expect(clientIp("::ffff:192.0.2.7", undefined, NONE)).toBe("192.0.2.7");
    expect(clientIp("2001:db8::7", undefined, NONE)).toBe("2001:db8::7");
    const v6 = trustedProxyList(["fd00::/8"]);
    expect(clientIp("fd00::10", "2001:db8::7", v6)).toBe("2001:db8::7");
  });

  it("says unknown when there is no address at all", () => {
    expect(clientIp(undefined, "203.0.113.66", ADMIN)).toBe("unknown");
  });
});
