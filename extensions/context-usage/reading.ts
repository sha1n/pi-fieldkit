import type { ContextUsage, CustomMessageEntryDraft } from '@earendil-works/pi-coding-agent';
import { compactCount } from '../../lib/format.ts';

export const CUSTOM_TYPE = 'context-usage';

/** The highest percentage a reading may carry; above 100 leaves room for an over-window estimate before compaction. */
export const MAX_READING_PERCENT = 200;

export interface Reading {
  /** Unrounded percentage of the context window, as pi reports it. */
  percent: number;
  contextWindow: number;
}

/**
 * The reading to emit for `usage` against `baseline`, the highest reading since the latest compaction or window
 * change, or `null` when none is due: usage is unavailable, readings are off (`step` is `null`), or the window is
 * unchanged and usage is not in a step bucket above the baseline's. Drops are not reported, so an oscillating
 * usage adds no readings.
 */
export function nextReading(baseline: Reading | undefined, usage: ContextUsage | undefined, step: number | null): Reading | null {
  if (step === null || !usage || usage.percent === null) return null;
  const next = { percent: usage.percent, contextWindow: usage.contextWindow };
  if (!isReading(next)) return null;
  if (!baseline || baseline.contextWindow !== next.contextWindow) return next;
  return Math.floor(next.percent / step) > Math.floor(baseline.percent / step) ? next : null;
}

/** The session operations a branch walk needs; entries link to their parent by `parentId`. */
export interface BranchSource {
  getLeafId(): string | null;
  getEntry(id: string): unknown;
}

/**
 * The highest reading on the session's active branch since the latest compaction or window change. Session
 * entries are append-only, so the result for a leaf still holds when a later lookup's walk reaches that leaf.
 */
export class ReadingTracker {
  #session: BranchSource | undefined;
  #leafId: string | null = null;
  #last: Reading | undefined;

  /** Forgets the previous lookup; needed when pi reuses a session manager for another session. */
  reset(): void {
    this.#session = undefined;
  }

  last(session: BranchSource): Reading | undefined {
    const leafId = session.getLeafId();
    const last = this.#walk(session, leafId);
    this.#session = session;
    this.#leafId = leafId;
    this.#last = last;
    return last;
  }

  #walk(session: BranchSource, leafId: string | null): Reading | undefined {
    const known = this.#session === session;
    let highest: Reading | undefined;
    const seen = new Set<string>();
    // A parent id that is not a non-empty string, or one already visited, ends the walk as the root would.
    for (let id: unknown = leafId; typeof id === 'string' && id !== '' && !seen.has(id); ) {
      seen.add(id);
      if (known && id === this.#leafId) return higher(highest, this.#last);
      const entry = session.getEntry(id) as { parentId?: unknown } | undefined;
      const found = classify(entry);
      if (found === COMPACTION) return highest;
      if (found) {
        if (highest && found.contextWindow !== highest.contextWindow) return highest;
        highest = higher(highest, found);
      }
      id = entry?.parentId ?? null;
    }
    return highest;
  }
}

/** The higher of `later` and an `earlier` reading, which counts only while the window is unchanged. */
function higher(later: Reading | undefined, earlier: Reading | undefined): Reading | undefined {
  if (!later) return earlier;
  if (!earlier || earlier.contextWindow !== later.contextWindow) return later;
  return earlier.percent > later.percent ? earlier : later;
}

const COMPACTION = Symbol('compaction');

function classify(value: unknown): Reading | typeof COMPACTION | undefined {
  const entry = value as { type?: unknown; customType?: unknown; details?: unknown } | null | undefined;
  if (entry?.type === 'compaction') return COMPACTION;
  if (entry?.type === 'custom_message' && entry.customType === CUSTOM_TYPE && isReading(entry.details)) {
    return { percent: entry.details.percent, contextWindow: entry.details.contextWindow };
  }
  return undefined;
}

export function readingMessage(reading: Reading): string {
  return (
    `[${CUSTOM_TYPE}] ${Math.round(reading.percent)}% of ${compactCount(reading.contextWindow)} tokens. ` +
    'Informational; act only if your instructions set a context budget.'
  );
}

/**
 * `messages` with each context-usage message's content replaced by `readingMessage` of its details and each one
 * whose details are not a valid reading removed, or `null` when every reading already carries its canonical text.
 * Returning `null` for an unchanged list keeps pi from replacing the conversation, which would replay the system
 * prompt and break the prompt cache.
 */
export function canonicalReadings<M>(messages: readonly M[]): M[] | null {
  let changed = false;
  const result: M[] = [];
  for (const message of messages) {
    const m = message as { role?: unknown; customType?: unknown; content?: unknown; details?: unknown };
    if (m?.role !== 'custom' || m.customType !== CUSTOM_TYPE) {
      result.push(message);
      continue;
    }
    if (!isReading(m.details)) {
      changed = true;
      continue;
    }
    const text = readingMessage({ percent: m.details.percent, contextWindow: m.details.contextWindow });
    if (m.content === text) {
      result.push(message);
      continue;
    }
    changed = true;
    result.push({ ...message, content: text });
  }
  return changed ? result : null;
}

export function readingEntry(reading: Reading): CustomMessageEntryDraft {
  return { type: 'custom_message', customType: CUSTOM_TYPE, content: readingMessage(reading), display: false, details: reading };
}

export function isReading(value: unknown): value is Reading {
  const r = value as Partial<Reading> | null;
  return (
    typeof r?.percent === 'number' &&
    Number.isFinite(r.percent) &&
    r.percent >= 0 &&
    r.percent <= MAX_READING_PERCENT &&
    typeof r.contextWindow === 'number' &&
    Number.isFinite(r.contextWindow) &&
    r.contextWindow > 0
  );
}
