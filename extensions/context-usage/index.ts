import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { contextEstimate } from '../../lib/context-estimate.ts';
import { nextReading, ReadingTracker, readingEntry } from './reading.ts';
import { DEFAULT_STEP, readSettings } from './settings.ts';

export default function (pi: ExtensionAPI) {
  let step: number | null = DEFAULT_STEP;
  const tracker = new ReadingTracker();

  // pi.getSettings() is unavailable while the extension loads.
  pi.on('session_start', (_event, ctx) => {
    tracker.reset();
    const { settings, problems } = readSettings(pi.getSettings());
    step = settings.step;
    if (ctx.hasUI) for (const problem of problems) ctx.ui.notify(problem, 'warning');
  });

  // State comes from the session, not memory, so it survives /resume, /reload and fork.
  pi.on('turn_end', (event, ctx) => {
    if (step === null) return;
    // getContextUsage() measures the committed history, so after a proposed compaction it is stale; the next
    // turn reads fresh because the lookup stops at the persisted compaction.
    if (event.entries.some((entry) => entry.type === 'compaction')) return;
    const baseline = tracker.last(ctx.sessionManager);
    const reading = nextReading(baseline, contextEstimate(ctx), step);
    if (!reading) return;
    return { entries: [...event.entries, readingEntry(reading)] };
  });
}
