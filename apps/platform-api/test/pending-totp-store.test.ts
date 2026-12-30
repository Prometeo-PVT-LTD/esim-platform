import { describe, expect, it } from "vitest";
import { PendingTotpStore } from "../src/modules/auth/pending-totp-store.js";
import { FakeClock } from "./fake-clock.js";

describe("PendingTotpStore", () => {
  it("gives the pending secret back only to the session that started it", () => {
    const store = new PendingTotpStore(new FakeClock());
    store.put("user-1", "session-a", "made-up-enc-1");
    expect(store.find("user-1", "session-a")).toBe("made-up-enc-1");
    expect(store.find("user-1", "session-b")).toBeNull();
    expect(store.find("user-2", "session-a")).toBeNull();
  });

  it("expires after 5 minutes", () => {
    const clock = new FakeClock();
    const store = new PendingTotpStore(clock);
    store.put("user-1", "session-a", "made-up-enc-1");
    clock.advance({ minutes: 4, seconds: 59 });
    expect(store.find("user-1", "session-a")).toBe("made-up-enc-1");
    clock.advance({ seconds: 1 });
    expect(store.find("user-1", "session-a")).toBeNull();
    expect(store.size).toBe(0);
  });

  it("keeps one per person: starting again replaces it", () => {
    const store = new PendingTotpStore(new FakeClock());
    store.put("user-1", "session-a", "made-up-enc-1");
    store.put("user-1", "session-b", "made-up-enc-2");
    expect(store.find("user-1", "session-a")).toBeNull();
    expect(store.find("user-1", "session-b")).toBe("made-up-enc-2");
    expect(store.size).toBe(1);
  });

  it("removes only the secret it was asked about, so a newer start survives", () => {
    const store = new PendingTotpStore(new FakeClock());
    store.put("user-1", "session-a", "made-up-enc-1");
    store.put("user-1", "session-a", "made-up-enc-2");
    store.remove("user-1", "made-up-enc-1");
    expect(store.find("user-1", "session-a")).toBe("made-up-enc-2");
    store.remove("user-1", "made-up-enc-2");
    expect(store.find("user-1", "session-a")).toBeNull();
  });

  it("drops expired entries when a new one is added", () => {
    const clock = new FakeClock();
    const store = new PendingTotpStore(clock);
    store.put("user-1", "session-a", "made-up-enc-1");
    clock.advance({ minutes: 6 });
    store.put("user-2", "session-b", "made-up-enc-2");
    expect(store.size).toBe(1);
  });
});
