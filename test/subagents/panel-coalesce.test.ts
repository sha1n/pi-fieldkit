import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { fakeKeybindings, NOW, runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createAgentsPanel } = await import('../../extensions/subagents/ui/panel.ts');
const { COALESCE_MS } = await import('../../extensions/subagents/ui/coalesce.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

/** A registry double that counts `list` calls and emits single run views, as the registry does per event. */
function eventRegistry(initial: RunView[]) {
  const listeners = new Set<(view: RunView) => void>();
  let listCalls = 0;
  return {
    listCalls: () => listCalls,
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
    stop: () => Promise.resolve('stopped' as const),
    moveToBackground: () => true,
  };
}

function panel(initial: RunView[]) {
  const registry = eventRegistry(initial);
  const renderAt: number[] = [];
  const component = createAgentsPanel({
    registry,
    tui: { requestRender: () => void renderAt.push(Date.now()) },
    theme: plainTheme,
    keybindings: fakeKeybindings,
    now: () => NOW,
    done: () => {},
  });
  return { component, registry, renderAt };
}

const history = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    runView({ agentId: `old${i}`, description: `old task ${i}`, state: 'completed', endedAt: NOW - 100_000 }),
  );

const lineOf = (lines: readonly string[], text: string) => lines.find((line) => line.includes(text));

describe('agents panel update coalescing', () => {
  it('does not request a render synchronously from a registry event', () => {
    const { component, registry, renderAt } = panel([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', toolCalls: 1 }));
    assert.equal(renderAt.length, 0);
    mock.timers.tick(COALESCE_MS);
    assert.equal(renderAt.length, 1);
    component.dispose();
  });

  it('requests a bounded number of renders per second for a streaming child', () => {
    const { component, registry, renderAt } = panel([runView({ agentId: 'a1' })]);
    for (let t = 0; t < 1_000; t++) {
      registry.emit(runView({ agentId: 'a1', usage: { input: t, output: t, cacheRead: 0, cacheWrite: 0, cost: 0 } }));
      mock.timers.tick(1);
    }
    assert.ok(renderAt.length <= Math.ceil(1_000 / COALESCE_MS) + 1, `${renderAt.length} renders in one second`);
    component.dispose();
  });

  for (const state of ['completed', 'failed', 'stopped'] as const) {
    it(`renders the final ${state} state that ends a rate-limited burst`, () => {
      const { component, registry, renderAt } = panel([runView({ agentId: 'a1', description: 'final task' })]);
      for (let t = 0; t < 250; t++) {
        registry.emit(runView({ agentId: 'a1', description: 'final task', toolCalls: t }));
        mock.timers.tick(1);
      }
      registry.emit(runView({ agentId: 'a1', description: 'final task', state, endedAt: NOW }));
      const endedAt = Date.now();
      mock.timers.tick(COALESCE_MS);
      assert.ok(
        renderAt.some((at) => at >= endedAt),
        'a render was requested after the final event',
      );
      const line = lineOf(component.render(120), 'final task');
      assert.ok(line, 'the run is listed');
      if (state === 'completed') assert.match(line, /✓/);
      else assert.match(line, new RegExp(`✗.*${state}`));
      component.dispose();
    });
  }

  it('cancels a pending render on dispose', () => {
    const { component, registry, renderAt } = panel([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', toolCalls: 1 }));
    component.dispose();
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(renderAt.length, 0);
  });
});

describe('agents panel per-event work', () => {
  it('does not rebuild the run list from the registry on each event', () => {
    const { component, registry } = panel([...history(1_000), runView({ agentId: 'a1' })]);
    const before = registry.listCalls();
    for (let i = 0; i < 100; i++) registry.emit(runView({ agentId: 'a1', toolCalls: i }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(registry.listCalls(), before);
    component.dispose();
  });

  it('updates the changed row from the event', () => {
    const { component, registry } = panel([...history(3), runView({ agentId: 'a1', description: 'live task' })]);
    registry.emit(runView({ agentId: 'a1', description: 'live task', state: 'failed', endedAt: NOW }));
    assert.match(lineOf(component.render(120), 'live task')!, /failed/);
  });

  it('adds a run that first appears in an event, newest first', () => {
    const { component, registry } = panel(history(2));
    registry.emit(runView({ agentId: 'a9', description: 'added task', state: 'queued', startedAt: undefined }));
    const lines = component.render(120);
    const added = lines.findIndex((line) => line.includes('added task'));
    const old = lines.findIndex((line) => line.includes('old task'));
    assert.ok(added >= 0, 'the new run is listed');
    assert.ok(added < old, 'the new run is listed before older runs');
    assert.equal(lines.filter((line) => line.includes('added task')).length, 1);
  });
});
