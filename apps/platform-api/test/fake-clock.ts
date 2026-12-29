import type { Clock } from "../src/core/clock.js";

/** A clock that stands still until a test moves it. */
export class FakeClock implements Clock {
  #now: number;

  constructor(start = "2027-01-04T09:00:00.000Z") {
    this.#now = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.#now);
  }

  advance({
    minutes = 0,
    seconds = 0,
    hours = 0,
  }: {
    minutes?: number;
    seconds?: number;
    hours?: number;
  }): void {
    this.#now += ((hours * 60 + minutes) * 60 + seconds) * 1000;
  }
}
