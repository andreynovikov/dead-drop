import type { Clock } from '../../server/lib/clock.ts';

/** Manually driven clock for expiry tests. */
export class TestClock implements Clock {
  private current: number;

  constructor(start = Date.UTC(2026, 11, 7, 12, 0, 0)) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}
