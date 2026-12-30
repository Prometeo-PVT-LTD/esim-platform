import { describe, expect, it } from "vitest";
import { PasskeyChallengeStore } from "../src/modules/auth/passkeys/passkey-challenge-store.js";
import { FakeClock } from "./fake-clock.js";

describe("PasskeyChallengeStore", () => {
  it("gives a random challenge that works once, for its user and purpose", () => {
    const store = new PasskeyChallengeStore(new FakeClock());
    const challenge = store.issue("user-1", "register");
    expect(challenge).toMatch(/^[\w-]{43}$/);
    expect(store.consume(challenge, "user-1", "register")).toBe(true);
    expect(store.consume(challenge, "user-1", "register")).toBe(false);
  });

  it("refuses another user or purpose, and is used up by the refusal", () => {
    const store = new PasskeyChallengeStore(new FakeClock());
    const forOther = store.issue("user-1", "register");
    expect(store.consume(forOther, "user-2", "register")).toBe(false);
    expect(store.consume(forOther, "user-1", "register")).toBe(false);

    const forSignIn = store.issue("user-1", "sign_in");
    expect(store.consume(forSignIn, "user-1", "step_up")).toBe(false);
    expect(store.consume(forSignIn, "user-1", "sign_in")).toBe(false);
  });

  it("expires after 5 minutes", () => {
    const clock = new FakeClock();
    const store = new PasskeyChallengeStore(clock);
    const early = store.issue("user-1", "register");
    clock.advance({ minutes: 4, seconds: 59 });
    expect(store.consume(early, "user-1", "register")).toBe(true);
    const late = store.issue("user-1", "register");
    clock.advance({ minutes: 5 });
    expect(store.consume(late, "user-1", "register")).toBe(false);
  });

  it("can be tied to another value that must come back with it", () => {
    const store = new PasskeyChallengeStore(new FakeClock());
    const challenge = store.issue("user-1", "sign_in", "step-token-a");
    expect(store.consume(challenge, "user-1", "sign_in", "step-token-b")).toBe(false);
    const again = store.issue("user-1", "sign_in", "step-token-a");
    expect(store.consume(again, "user-1", "sign_in")).toBe(false);
    const third = store.issue("user-1", "sign_in", "step-token-a");
    expect(store.consume(third, "user-1", "sign_in", "step-token-a")).toBe(true);
  });

  it("new options replace the user's open challenge for the same purpose only", () => {
    const store = new PasskeyChallengeStore(new FakeClock());
    const first = store.issue("user-1", "register");
    const other = store.issue("user-1", "step_up");
    const second = store.issue("user-1", "register");
    expect(store.consume(first, "user-1", "register")).toBe(false);
    expect(store.consume(second, "user-1", "register")).toBe(true);
    expect(store.consume(other, "user-1", "step_up")).toBe(true);
  });

  it("removeForUser ends every open challenge of that user only", () => {
    const store = new PasskeyChallengeStore(new FakeClock());
    const a = store.issue("user-1", "register");
    const b = store.issue("user-1", "step_up");
    const c = store.issue("user-2", "register");
    store.removeForUser("user-1");
    expect(store.consume(a, "user-1", "register")).toBe(false);
    expect(store.consume(b, "user-1", "step_up")).toBe(false);
    expect(store.consume(c, "user-2", "register")).toBe(true);
  });

  it("forgets expired challenges when new ones are given out", () => {
    const clock = new FakeClock();
    const store = new PasskeyChallengeStore(clock);
    store.issue("user-1", "register");
    store.issue("user-2", "register");
    expect(store.size).toBe(2);
    clock.advance({ minutes: 5 });
    store.issue("user-3", "register");
    expect(store.size).toBe(1);
  });
});
