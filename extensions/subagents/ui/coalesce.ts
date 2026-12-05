/** The minimum spacing of coalesced UI updates: at most 10 per second. */
export const COALESCE_MS = 100;

export interface Coalescer {
  /** Schedules a call; never calls back synchronously. */
  request(): void;
  /** Runs a pending call at once. */
  flush(): void;
  /** Cancels a pending call and ignores later requests. */
  dispose(): void;
}

/**
 * Rate-limits `fn` to one call per `intervalMs`. The first request of an idle period runs on the next timer turn;
 * requests during the interval collapse into one trailing call, so the last request of a burst always runs.
 * An error thrown by `fn` is swallowed: callers are UI observers that must not break the event source.
 */
export function createCoalescer(fn: () => void, intervalMs: number = COALESCE_MS): Coalescer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let disposed = false;
  let lastRun = -Infinity;

  function run(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = false;
    lastRun = Date.now();
    try {
      fn();
    } catch {
      // Observer failures must not stop later updates.
    }
  }

  return {
    request() {
      if (disposed) return;
      pending = true;
      if (timer !== undefined) return;
      timer = setTimeout(run, Math.max(0, lastRun + intervalMs - Date.now()));
      timer.unref?.();
    },
    flush() {
      if (!disposed && pending) run();
    },
    dispose() {
      disposed = true;
      pending = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}
