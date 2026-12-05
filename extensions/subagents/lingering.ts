// Children that did not exit after SIGKILL may still be alive after their registry is gone, as after
// a reload or a session switch in the same process. Every registry counts them against its
// `maxConcurrent`, so a new generation cannot run past the limit alongside them. pi's `/reload`
// evaluates this module afresh, so the reservations live in a process-wide singleton.

const BROKER_KEY = Symbol.for('pi-fieldkit.subagents.lingering');
const BROKER_VERSION = 1;

interface Broker {
  version: typeof BROKER_VERSION;
  pids: Set<number>;
  listeners: Set<() => void>;
}

function broker(): Broker {
  const global = globalThis as Record<symbol, unknown>;
  const existing = global[BROKER_KEY] as Partial<Broker> | undefined;
  if (existing?.version === BROKER_VERSION) return existing as Broker;
  const created: Broker = { version: BROKER_VERSION, pids: new Set(), listeners: new Set() };
  global[BROKER_KEY] = created;
  return created;
}

/** Counts the child until its exit is observed; tracking a pid again is a no-op. */
export function trackLingering(pid: number, processExit: Promise<void>): void {
  const { pids, listeners } = broker();
  if (pids.has(pid)) return;
  pids.add(pid);
  void processExit.then(() => {
    pids.delete(pid);
    for (const listener of [...listeners]) listener();
  });
}

export function lingeringCount(): number {
  return broker().pids.size;
}

/** Calls the listener whenever a lingering child exits; returns the unsubscribe function. */
export function onLingeringExit(listener: () => void): () => void {
  const { listeners } = broker();
  listeners.add(listener);
  return () => listeners.delete(listener);
}
