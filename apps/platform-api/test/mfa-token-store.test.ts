import { describe, expect, it } from "vitest";
import { MfaTokenStore, passwordFingerprint } from "../src/modules/auth/mfa-token-store.js";
import { FakeClock } from "./fake-clock.js";

const HASH = "$argon2id$made-up-hash";

describe("MfaTokenStore", () => {
  it("gives a random token tied to the user and the password at the time", () => {
    const store = new MfaTokenStore(new FakeClock());
    const token = store.issue("user-1", HASH);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(store.issue("user-1", HASH)).not.toBe(token);
    expect(store.find(token)).toEqual({
      userId: "user-1",
      passwordFingerprint: passwordFingerprint(HASH),
    });
  });

  it("expires after 5 minutes", () => {
    const clock = new FakeClock();
    const store = new MfaTokenStore(clock);
    const token = store.issue("user-1", HASH);
    clock.advance({ minutes: 4, seconds: 59 });
    expect(store.find(token)).not.toBeNull();
    clock.advance({ seconds: 1 });
    expect(store.find(token)).toBeNull();
  });

  it("is used up by remove, and removeForUser ends all of one user's tokens", () => {
    const store = new MfaTokenStore(new FakeClock());
    const a = store.issue("user-1", HASH);
    const b = store.issue("user-1", HASH);
    const other = store.issue("user-2", HASH);
    store.remove(a);
    expect(store.find(a)).toBeNull();
    store.removeForUser("user-1");
    expect(store.find(b)).toBeNull();
    expect(store.find(other)).not.toBeNull();
  });

  it("refuses unknown tokens", () => {
    expect(new MfaTokenStore(new FakeClock()).find("made-up-token")).toBeNull();
  });

  it("notices a changed password through the fingerprint", () => {
    expect(passwordFingerprint(HASH)).not.toBe(passwordFingerprint(`${HASH}2`));
    expect(passwordFingerprint(HASH)).not.toContain("argon2");
  });
});
