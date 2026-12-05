import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { NOW, runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createLiveRuns } = await import('../../extensions/subagents/ui/live-runs.ts');
const { COALESCE_MS } = await import('../../extensions/subagents/ui/coalesce.ts');
const { WIDGET_RECENT_MS, agentRows, widgetLines } = await import('../../extensions/subagents/ui/widget.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

function eventRegistry(initial: RunView[]) {
  const listeners = new Set<(view: RunView) => void>();
  let listCalls = 0;
  return {
    listCalls: () => listCalls,
    listenerCount: () => listeners.size,
    emit(view: RunView) {
      for (const listener of [...listeners]) listener(view);
    },
    list() {
      listCalls++;
      return [...initial];
    },
    subscribe(listener: (view: RunView) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

function live(initial: RunView[]) {
  const registry = eventRegistry(initial);
  let clock = NOW;
  const changedAt: number[] = [];
  const tracker = createLiveRuns({ registry, now: () => clock, onChange: () => void changedAt.push(Date.now()) });
  return {
    tracker,
    registry,
    changedAt,
    advanceClock: (ms: number) => {
      clock += ms;
    },
  };
}

const ids = (runs: readonly RunView[]) => runs.map((run) => run.agentId);

const ended = (count: number) =>
  Array.from({ length: count }, (_, i) => runView({ agentId: `old${i}`, state: 'completed', endedAt: NOW - WIDGET_RECENT_MS - 1_000 }));

describe('createLiveRuns tracking', () => {
  it('seeds from the registry once and keeps only active and recently ended runs', () => {
    const { tracker, registry } = live([
      ...ended(1_000),
      runView({ agentId: 'recent', state: 'completed', endedAt: NOW - 1_000 }),
      runView({ agentId: 'active', state: 'running' }),
      runView({ agentId: 'queued', state: 'queued', startedAt: undefined }),
    ]);
    assert.equal(registry.listCalls(), 1);
    assert.deepEqual(ids(tracker.runs()).sort(), ['active', 'queued', 'recent']);
    tracker.dispose();
  });

  it('never lists the registry again on events', () => {
    const { tracker, registry } = live([...ended(1_000), runView({ agentId: 'a1' })]);
    for (let i = 0; i < 100; i++) registry.emit(runView({ agentId: 'a1', toolCalls: i }));
    mock.timers.tick(COALESCE_MS);
    tracker.runs();
    assert.equal(registry.listCalls(), 1);
    tracker.dispose();
  });

  it('adds a run that first appears in an event', () => {
    const { tracker, registry } = live([]);
    registry.emit(runView({ agentId: 'a1', state: 'queued', startedAt: undefined }));
    assert.deepEqual(ids(tracker.runs()), ['a1']);
    tracker.dispose();
  });

  it('reflects the latest view of each run', () => {
    const { tracker, registry } = live([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', state: 'failed', endedAt: NOW }));
    assert.equal(tracker.runs()[0]?.state, 'failed');
    tracker.dispose();
  });

  it('drops an ended run once it is no longer recent', () => {
    const { tracker, registry, advanceClock } = live([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', state: 'completed', endedAt: NOW }));
    assert.deepEqual(ids(tracker.runs()), ['a1']);
    advanceClock(WIDGET_RECENT_MS);
    assert.deepEqual(ids(tracker.runs()), []);
    tracker.dispose();
  });

  it('keeps registry order, so the widget shows the same rows as for the full list', () => {
    const all = [
      runView({ agentId: 'a1', description: 'first', state: 'completed', endedAt: NOW - 1_000 }),
      ...ended(50),
      runView({ agentId: 'a2', description: 'second', state: 'running' }),
      runView({ agentId: 'a3', description: 'third', state: 'queued', startedAt: undefined }),
    ];
    const { tracker } = live(all);
    assert.deepEqual(widgetLines(tracker.runs(), { now: NOW }), widgetLines(all, { now: NOW }));
    tracker.dispose();
  });
});

describe('createLiveRuns change notification', () => {
  it('does not notify synchronously from an event', () => {
    const { tracker, registry, changedAt } = live([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', toolCalls: 1 }));
    assert.equal(changedAt.length, 0);
    mock.timers.tick(COALESCE_MS);
    assert.equal(changedAt.length, 1);
    tracker.dispose();
  });

  it('does not notify for an event that changes no displayed field', () => {
    const { tracker, registry, changedAt } = live([runView({ agentId: 'a1', toolCalls: 2 })]);
    for (let i = 0; i < 50; i++) {
      registry.emit(
        runView({
          agentId: 'a1',
          toolCalls: 2,
          activity: [`streamed ${i}`],
          usage: { input: i, output: i, cacheRead: 0, cacheWrite: 0, cost: 0 },
        }),
      );
    }
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(changedAt.length, 0);
    tracker.dispose();
  });

  for (const [field, view] of [
    ['state', runView({ agentId: 'a1', state: 'starting' })],
    ['tool count', runView({ agentId: 'a1', toolCalls: 3 })],
    ['background flag', runView({ agentId: 'a1', background: true })],
    ['start time', runView({ agentId: 'a1', startedAt: NOW - 1 })],
    ['context tokens', runView({ agentId: 'a1', contextTokens: 5_000 })],
    ['context window', runView({ agentId: 'a1', contextWindow: 200_000 })],
  ] as const) {
    it(`notifies when the ${field} changes`, () => {
      const { tracker, registry, changedAt } = live([runView({ agentId: 'a1' })]);
      registry.emit(view);
      mock.timers.tick(COALESCE_MS);
      assert.equal(changedAt.length, 1);
      tracker.dispose();
    });
  }

  it('notifies once for each change of the context tokens, and not for a repeated value', () => {
    const { tracker, registry, changedAt } = live([runView({ agentId: 'a1', contextTokens: 5_000, contextWindow: 200_000 })]);
    registry.emit(runView({ agentId: 'a1', contextTokens: 5_000, contextWindow: 200_000, activity: ['streamed'] }));
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(changedAt.length, 0);
    registry.emit(runView({ agentId: 'a1', contextTokens: 9_000, contextWindow: 200_000 }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(changedAt.length, 1);
    assert.equal(tracker.runs()[0]?.contextTokens, 9_000);
    tracker.dispose();
  });

  it('notifies a bounded number of times per second for a streaming child', () => {
    const { tracker, registry, changedAt } = live([runView({ agentId: 'a1' })]);
    for (let t = 0; t < 1_000; t++) {
      registry.emit(runView({ agentId: 'a1', toolCalls: t + 1 }));
      mock.timers.tick(1);
    }
    assert.ok(changedAt.length <= Math.ceil(1_000 / COALESCE_MS) + 1, `${changedAt.length} notifications in one second`);
    tracker.dispose();
  });

  for (const state of ['completed', 'failed', 'stopped'] as const) {
    it(`notifies after the final ${state} event of a rate-limited burst`, () => {
      const { tracker, registry, changedAt } = live([runView({ agentId: 'a1' })]);
      for (let t = 0; t < 250; t++) {
        registry.emit(runView({ agentId: 'a1', toolCalls: t + 1 }));
        mock.timers.tick(1);
      }
      registry.emit(runView({ agentId: 'a1', toolCalls: 250, state, endedAt: NOW }));
      const endedAt = Date.now();
      mock.timers.tick(COALESCE_MS);
      assert.ok(
        changedAt.some((at) => at >= endedAt),
        'a notification followed the final event',
      );
      assert.equal(tracker.runs()[0]?.state, state);
      tracker.dispose();
    });
  }

  it('notifies when a new run appears', () => {
    const { tracker, registry, changedAt } = live([]);
    registry.emit(runView({ agentId: 'a1', state: 'queued', startedAt: undefined }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(changedAt.length, 1);
    tracker.dispose();
  });

  it('unsubscribes and cancels a pending notification on dispose', () => {
    const { tracker, registry, changedAt } = live([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', toolCalls: 1 }));
    tracker.dispose();
    assert.equal(registry.listenerCount(), 0);
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(changedAt.length, 0);
  });
});

describe('createLiveRuns lingering runs', () => {
  const lingering = (pids?: number[]) =>
    runView({ agentId: 'a1', state: 'completed', endedAt: NOW, ...(pids ? { lingeringPids: pids } : {}) });

  it('keeps an ended run with live lingering pids past the recent window', () => {
    const { tracker, registry, advanceClock } = live([runView({ agentId: 'a1' })]);
    registry.emit(lingering([4242]));
    advanceClock(WIDGET_RECENT_MS + 60_000);
    assert.deepEqual(ids(tracker.runs()), ['a1']);
    tracker.dispose();
  });

  it('keeps a lingering run it was seeded with past the recent window', () => {
    const { tracker } = live([
      runView({ agentId: 'a1', state: 'failed', endedAt: NOW - WIDGET_RECENT_MS - 60_000, lingeringPids: [4242] }),
    ]);
    assert.deepEqual(ids(tracker.runs()), ['a1']);
    tracker.dispose();
  });

  it('gives the footer a row with the lingering pids past the recent window', () => {
    const { tracker, registry, advanceClock } = live([runView({ agentId: 'a1' })]);
    registry.emit(lingering([4242]));
    advanceClock(WIDGET_RECENT_MS + 60_000);
    const { rows } = agentRows(tracker.runs(), { now: NOW + WIDGET_RECENT_MS + 60_000 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, 'pid 4242 alive');
    tracker.dispose();
  });

  it('notifies when only the lingering pids change', () => {
    const { tracker, registry, changedAt } = live([lingering([4242, 4343])]);
    registry.emit(lingering([4343]));
    mock.timers.tick(COALESCE_MS);
    assert.equal(changedAt.length, 1);
    tracker.dispose();
  });

  it('notifies when the last lingering pid is gone', () => {
    const { tracker, registry, changedAt } = live([lingering([4242])]);
    registry.emit(lingering());
    mock.timers.tick(COALESCE_MS);
    assert.equal(changedAt.length, 1);
    tracker.dispose();
  });

  it('drops the run once its last lingering pid is gone after the recent window', () => {
    const { tracker, registry, advanceClock } = live([runView({ agentId: 'a1' })]);
    registry.emit(lingering([4242]));
    advanceClock(WIDGET_RECENT_MS + 60_000);
    assert.deepEqual(ids(tracker.runs()), ['a1']);
    registry.emit(lingering());
    assert.deepEqual(ids(tracker.runs()), []);
    assert.deepEqual(agentRows(tracker.runs(), { now: NOW + WIDGET_RECENT_MS + 60_000 }).rows, []);
    tracker.dispose();
  });
});
