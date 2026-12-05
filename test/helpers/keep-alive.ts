import { after } from 'node:test';

/**
 * Holds the event loop open until the file's tests finish.
 *
 * `AbortSignal.timeout` uses an unref'd timer, so a test that waits only on it, against a mocked fetch, leaves no
 * referenced handle. Before Node 24 the test runner then cancels every pending test in the file ("Promise resolution
 * is still pending but the event loop has already resolved"); Node 24 waits for them itself (nodejs/node#56664).
 * Call at module load, before any test enables mock timers, so the real timer functions are used.
 */
export function keepEventLoopAlive(): void {
  const clear = clearInterval;
  const handle = setInterval(() => {}, 1 << 30);
  after(() => clear(handle));
}
