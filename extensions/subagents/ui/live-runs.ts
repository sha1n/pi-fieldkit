import type { Registry, RunView } from '../registry.ts';
import { createCoalescer } from './coalesce.ts';
import { isActive } from './rows.ts';
import { WIDGET_RECENT_MS, selectRuns, type RunSelection } from './widget.ts';

export interface LiveRunsOptions {
  registry: Pick<Registry, 'list' | 'subscribe'>;
  now: () => number;
  /** Called, coalesced, after an event changes a field the widget shows. */
  onChange: () => void;
}

export interface LiveRuns {
  /** Active, recently ended and lingering runs, in registry order; a shared snapshot callers do not mutate. */
  runs(): readonly RunView[];
  /** The rows the widget shows out of `runs()`, cached with it. */
  selection(): RunSelection;
  dispose(): void;
}

/** A run whose processes linger holds its slot, so it stays shown past the recent window until its last pid is gone. */
const isShown = (run: RunView, now: number): boolean =>
  isActive(run) || (run.lingeringPids?.length ?? 0) > 0 || (run.endedAt !== undefined && now - run.endedAt < WIDGET_RECENT_MS);

/** The fields the widget shows, as primitives: a later view may share a mutable transcript with an earlier one. */
const displayKey = (run: RunView): string =>
  JSON.stringify([
    run.state,
    run.transcript.toolCallCount,
    run.background,
    run.startedAt,
    run.endedAt,
    run.type,
    run.description,
    run.contextTokens,
    run.contextWindow,
    run.displayModel,
    run.lingeringPids ?? [],
  ]);

/**
 * Tracks the runs the agents widget shows from registry events, so neither an event nor a render lists the whole
 * registry. The registry lists runs in the order it first added them; ordinals keep that order for runs that
 * leave the tracked set and come back, as a resumed run does.
 */
export function createLiveRuns(options: LiveRunsOptions): LiveRuns {
  const { registry, now } = options;
  const ordinals = new Map<string, number>();
  const tracked = new Map<string, RunView>();
  const shownKeys = new Map<string, string>();
  const notify = createCoalescer(options.onChange);
  /**
   * `runs()` and `selection()` as last computed; an event that changes a shown field clears them, and they are
   * recomputed once a tracked run may have expired. Views whose shown fields are unchanged may be stale in them.
   */
  let snapshot: { runs: readonly RunView[]; selection: RunSelection } | undefined;
  let expiresAt = Number.POSITIVE_INFINITY;

  function track(run: RunView): string {
    const key = displayKey(run);
    tracked.set(run.agentId, run);
    shownKeys.set(run.agentId, key);
    return key;
  }

  const seededAt = now();
  for (const run of registry.list()) {
    ordinals.set(run.agentId, ordinals.size);
    if (isShown(run, seededAt)) track(run);
  }

  const unsubscribe = registry.subscribe((view) => {
    if (!ordinals.has(view.agentId)) ordinals.set(view.agentId, ordinals.size);
    const before = shownKeys.get(view.agentId);
    if (track(view) === before) return;
    snapshot = undefined;
    notify.request();
  });

  function current(): { runs: readonly RunView[]; selection: RunSelection } {
    const at = now();
    if (snapshot && at < expiresAt) return snapshot;
    expiresAt = Number.POSITIVE_INFINITY;
    for (const [agentId, run] of tracked) {
      if (!isShown(run, at)) {
        tracked.delete(agentId);
        shownKeys.delete(agentId);
      } else if (!isActive(run) && !run.lingeringPids?.length && run.endedAt !== undefined) {
        expiresAt = Math.min(expiresAt, run.endedAt + WIDGET_RECENT_MS);
      }
    }
    const runs = [...tracked.values()].sort((a, b) => ordinals.get(a.agentId)! - ordinals.get(b.agentId)!);
    snapshot = { runs, selection: selectRuns(runs, at) };
    return snapshot;
  }

  return {
    runs: () => current().runs,
    selection: () => current().selection,
    dispose() {
      unsubscribe();
      notify.dispose();
    },
  };
}
