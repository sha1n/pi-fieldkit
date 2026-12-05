export interface WaitForOptions {
  /** Real time after which the wait rejects. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between polls. Default 5 ms. */
  intervalMs?: number;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls `predicate` until it holds; rejects with `timed out waiting for <label>` after `timeoutMs`, also while an
 * async predicate is still pending. Starts no poll at or after the deadline, accepts no async result after it, and sleeps no longer than the time left. Polls with `setTimeout` and measures with `Date.now`, so it does not progress
 * under mocked timers.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  { timeoutMs = 5_000, intervalMs = 5 }: WaitForOptions = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const timedOut = () => new Error(`timed out waiting for ${label}`);
  for (;;) {
    if (await beforeDeadline(predicate(), deadline, timedOut)) return;
    const remaining = deadline - Date.now();
    if (remaining <= intervalMs) {
      await sleep(Math.max(0, remaining));
      throw timedOut();
    }
    await sleep(intervalMs);
    if (Date.now() >= deadline) throw timedOut();
  }
}

async function beforeDeadline<T>(value: T | Promise<T>, deadline: number, timedOut: () => Error): Promise<T> {
  if (!(value instanceof Promise)) return value;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timedOut()), Math.max(0, deadline - Date.now()));
  });
  try {
    const result = await Promise.race([value, expiry]);
    if (Date.now() > deadline) throw timedOut();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
