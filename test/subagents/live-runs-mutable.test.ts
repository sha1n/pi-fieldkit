import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createLiveRuns } = await import('../../extensions/subagents/ui/live-runs.ts');
const { COALESCE_MS } = await import('../../extensions/subagents/ui/coalesce.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

describe('createLiveRuns with a shared live transcript', () => {
  it('notifies when only the tool count of the shared mutable transcript changes', () => {
    const listeners = new Set<(view: RunView) => void>();
    const first = runView({ agentId: 'a1', toolCalls: 1 });
    const registry = {
      list: () => [first],
      subscribe(listener: (view: RunView) => void) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    let changes = 0;
    const tracker = createLiveRuns({ registry, now: () => first.startedAt!, onChange: () => void changes++ });
    const transcript = first.transcript as { toolCallCount: number };
    transcript.toolCallCount = 2;
    for (const listener of listeners) listener({ ...first });
    mock.timers.tick(COALESCE_MS);
    assert.equal(changes, 1);
    tracker.dispose();
  });
});
