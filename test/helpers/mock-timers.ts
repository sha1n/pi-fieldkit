import { mock } from 'node:test';

/** Mocks every timer API and `Date`, with the clock at 0; restore with `mock.timers.reset()`. */
export function enableMockTimers(): void {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'setImmediate', 'Date'], now: 0 });
}
