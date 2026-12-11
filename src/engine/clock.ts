/**
 * saas-3.4a — the engine's only source of time. Every rule and every queue query takes `now` from
 * here (never `Date.now()` / SQL `now()` for a decision), so the tests run the rules on a simulated
 * clock: grouping, leases, staleness, caps.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock the tests move by hand. */
export class ManualClock implements Clock {
  private t: number;
  constructor(start: Date | number = Date.UTC(2001, 0, 15, 15, 0, 0)) {
    this.t = typeof start === 'number' ? start : start.getTime();
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): Date {
    this.t += ms;
    return this.now();
  }
  set(at: Date): void {
    this.t = at.getTime();
  }
}
