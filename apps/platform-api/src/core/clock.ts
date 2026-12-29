/** The current time. Injected, so tests can move time forward instead of waiting. */
export interface Clock {
  now(): Date;
}

/** Nest injection token for the Clock. */
export const CLOCK = Symbol("CLOCK");

export const systemClock: Clock = { now: () => new Date() };
