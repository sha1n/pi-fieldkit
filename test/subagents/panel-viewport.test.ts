import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { fakeKeybindings, KEYS, NOW, runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createAgentsPanel } = await import('../../extensions/subagents/ui/panel.ts');
const { COALESCE_MS } = await import('../../extensions/subagents/ui/coalesce.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

const ROWS = 24;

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

/** A panel on a terminal of `ROWS` rows whose theme counts the status icons it formats, one per rendered row. */
function panel(initial: RunView[]) {
  const registry = eventRegistry(initial);
  let renders = 0;
  let icons = 0;
  const theme = {
    ...plainTheme,
    fg: (_color: string, text: string) => {
      if (['✓', '✗', '●', '○'].includes(text)) icons++;
      return text;
    },
  };
  const component = createAgentsPanel({
    registry,
    tui: { requestRender: () => void renders++, terminal: { rows: ROWS } },
    theme,
    keybindings: fakeKeybindings,
    now: () => NOW,
    done: () => {},
  });
  const formatted = (fn: () => void) => {
    const before = icons;
    fn();
    return icons - before;
  };
  return { component, registry, renders: () => renders, formatted };
}

const history = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    runView({ agentId: `old${i}`, description: `old task ${i}`, state: 'completed', endedAt: NOW - 100_000 }),
  );

describe('agents panel viewport', () => {
  it('formats only the rows that fit the terminal, not the whole history', () => {
    const { component, formatted } = panel(history(1_000));
    let lines: readonly string[] = [];
    const rows = formatted(() => (lines = component.render(120)));
    assert.ok(rows > 0 && rows < ROWS, `${rows} rows formatted`);
    assert.ok(lines.length <= ROWS, `${lines.length} lines`);
    assert.match(lines[0]!, /of 1000/);
    component.dispose();
  });

  it('inserts a new run from an event without listing the registry and renders it within the viewport', () => {
    const { component, registry, formatted } = panel(history(1_000));
    component.render(120);
    let lines: readonly string[] = [];
    registry.emit(runView({ agentId: 'new', description: 'added task', state: 'queued', startedAt: undefined }));
    const rows = formatted(() => (lines = component.render(120)));
    assert.equal(registry.listCalls(), 1);
    assert.ok(rows < ROWS, `${rows} rows formatted`);
    assert.ok(lines[1]!.includes('added task'), 'the new run is the first row');
    component.dispose();
  });

  it('keeps the selection in view when it moves past the last visible row', () => {
    const { component } = panel(history(1_000));
    component.render(120);
    for (let i = 0; i < ROWS * 2; i++) component.handleInput(KEYS.down);
    const lines = component.render(120);
    assert.ok(
      lines.some((line) => line.startsWith('›')),
      'the selected row is rendered',
    );
    assert.equal(component.selectedAgentId, `old${999 - ROWS * 2}`);
    component.dispose();
  });

  it('does not redraw for an event that changes no displayed field', () => {
    const { component, registry, renders } = panel([runView({ agentId: 'a1' })]);
    for (let i = 0; i < 20; i++) registry.emit(runView({ agentId: 'a1', activity: [`streamed ${i}`] }));
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(renders(), 0);
    component.dispose();
  });

  it('redraws when the context tokens or the context window of a run change', () => {
    const { component, registry, renders } = panel([runView({ agentId: 'a1' })]);
    registry.emit(runView({ agentId: 'a1', contextTokens: 5_000 }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(renders(), 1);
    registry.emit(runView({ agentId: 'a1', contextTokens: 5_000, contextWindow: 200_000 }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(renders(), 2);
    registry.emit(runView({ agentId: 'a1', contextTokens: 9_000, contextWindow: 200_000 }));
    mock.timers.tick(COALESCE_MS);
    assert.equal(renders(), 3);
    registry.emit(runView({ agentId: 'a1', contextTokens: 9_000, contextWindow: 200_000, activity: ['streamed'] }));
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(renders(), 3);
    component.dispose();
  });

  it('redraws when a reused view object changes a displayed field in place', () => {
    const view = runView({ agentId: 'a1' });
    const { component, registry, renders } = panel([view]);
    view.usage.output += 1_000;
    registry.emit(view);
    mock.timers.tick(COALESCE_MS);
    assert.equal(renders(), 1);
    component.dispose();
  });
});

describe('agents panel type column', () => {
  it('does no type-width work when the uniquely widest run changes a row field', () => {
    const widest = runView({ agentId: 'wide', type: 'very-wide-agent-type', description: 'wide task' });
    const { component, registry } = panel([...history(1_000), widest]);
    const before = component.render(120);
    let typeReads = 0;
    const update = runView({ agentId: 'wide', type: 'very-wide-agent-type', description: 'wide task', toolCalls: 5 });
    const type = update.type;
    Object.defineProperty(update, 'type', {
      get: () => {
        typeReads++;
        return type;
      },
    });
    registry.emit(update);
    assert.equal(typeReads, 0);
    const after = component.render(120);
    const column = (lines: readonly string[]) => lines.find((line) => line.includes('old task'))!.indexOf('old task');
    assert.equal(column(after), column(before), 'the type column keeps its width');
    component.dispose();
  });
});
