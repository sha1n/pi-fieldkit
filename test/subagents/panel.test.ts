import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { RunView } from '../../extensions/subagents/registry.ts';
import { stripVTControlCharacters } from 'node:util';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { colorsOf, recordingTheme, unmarked } from './fixtures/recording-theme.ts';
import { fakeKeybindings, fakeRegistry, KEYS, NOW, runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createAgentsPanel, moveSelection, panelOrder } = await import('../../extensions/subagents/ui/panel.ts');

type PanelResult = Parameters<Parameters<typeof createAgentsPanel>[0]['done']>[0];

interface PanelOptions {
  selectedAgentId?: string;
  theme?: Parameters<typeof createAgentsPanel>[0]['theme'];
  now?: number;
  /** Terminal rows; without them every run is rendered. */
  rows?: number;
}

function panel(runs: RunView[], options: PanelOptions = {}) {
  const { theme = plainTheme, now = NOW, rows, ...rest } = options;
  const registry = fakeRegistry(runs);
  const results: PanelResult[] = [];
  let renders = 0;
  const component = createAgentsPanel({
    registry,
    tui: { requestRender: () => void renders++, ...(rows === undefined ? {} : { terminal: { rows } }) },
    theme,
    keybindings: fakeKeybindings,
    now: () => now,
    done: (result) => void results.push(result),
    ...rest,
  });
  return { component, registry, results, renders: () => renders };
}

/** The context cell of a run whose context tokens are unknown: a right-aligned – in the 11-cell context column. */
const NO_CONTEXT = '–'.padStart(11);

/** The model of `runView()`, shown whole in the model column. */
const MODEL = 'stub/model';

/** A panel row as the table lays it out: the status in 11 cells, the elapsed time right-aligned in six. */
const tableRow = (
  pointer: string,
  icon: string,
  type: string,
  model: string,
  description: string,
  status: string,
  context = NO_CONTEXT,
  elapsed = '',
  usage = '↑ 31k ↓2.0k',
) => `${pointer} ${icon} ${type}  ${model}  ${description}  ${status.padEnd(11)}  ${context}  ${elapsed.padStart(6)}  ${usage}`;

/** The run rows of the rendered panel, without the title and help lines and without escape sequences. */
const rowsOf = (lines: readonly string[]) => lines.slice(1, -1).map((line) => stripVTControlCharacters(line));

const THREE = [
  runView({ agentId: 'a1', description: 'oldest task', state: 'completed', endedAt: NOW - 100_000 }),
  runView({ agentId: 'a2', description: 'middle task', state: 'running' }),
  runView({ agentId: 'a3', description: 'newest task', state: 'queued', startedAt: undefined }),
];

const order = (lines: readonly string[]) =>
  lines.map((line) => /(oldest|middle|newest|added) task/.exec(line)?.[1]).filter((name) => name !== undefined);

describe('panelOrder', () => {
  it('lists runs newest first, by the order the registry added them', () => {
    const runs = [
      runView({ agentId: 'a1', startedAt: NOW - 1_000 }),
      runView({ agentId: 'a2', startedAt: NOW - 50_000 }),
      runView({ agentId: 'a3', startedAt: undefined, state: 'queued' }),
    ];
    assert.deepEqual(
      panelOrder(runs).map((run) => run.agentId),
      ['a3', 'a2', 'a1'],
    );
  });

  it('does not modify its input', () => {
    const runs = [runView({ agentId: 'a1' }), runView({ agentId: 'a2' })];
    panelOrder(runs);
    assert.deepEqual(
      runs.map((run) => run.agentId),
      ['a1', 'a2'],
    );
  });
});

describe('moveSelection', () => {
  it('moves by one and wraps at both ends', () => {
    assert.equal(moveSelection(0, 1, 3), 1);
    assert.equal(moveSelection(2, 1, 3), 0);
    assert.equal(moveSelection(0, -1, 3), 2);
    assert.equal(moveSelection(1, -1, 3), 0);
  });

  it('stays at 0 for an empty or single-item list', () => {
    assert.equal(moveSelection(0, 1, 0), 0);
    assert.equal(moveSelection(0, -1, 0), 0);
    assert.equal(moveSelection(0, 1, 1), 0);
  });
});

describe('agents panel rendering', () => {
  it('shows a row for every run, newest first', () => {
    const { component } = panel(THREE);
    assert.deepEqual(order(component.render(120)), ['newest', 'middle', 'oldest']);
  });

  it('shows a finished run however long ago it ended', () => {
    const { component } = panel([runView({ state: 'failed', description: 'oldest task', endedAt: NOW - 86_400_000 })]);
    assert.deepEqual(order(component.render(120)), ['oldest']);
  });

  it('shows status, type, description, elapsed time, and usage on a row', () => {
    const { component } = panel([runView({ type: 'explore', description: 'middle task', state: 'running' })]);
    const row = component.render(200).find((line) => line.includes('middle task'))!;
    assert.equal(row, tableRow('›', '●', 'explore', MODEL, 'middle task', '0 tools', NO_CONTEXT, '48s'));
  });

  it('shortens a long description to keep the status, context, elapsed time, and usage on a tight row', () => {
    const description = `middle task ${'x'.repeat(200)}`;
    const { component } = panel([runView({ type: 'explore', description, state: 'running', toolCalls: 12 })]);
    const row = component.render(95).find((line) => line.includes('middle task'))!;
    assert.equal(row.length, 95);
    assert.ok(row.startsWith('› ● explore  stub/model  middle task xxx'), JSON.stringify(row));
    assert.ok(row.endsWith(`  12 tools     ${NO_CONTEXT}     48s  ↑ 31k ↓2.0k`), JSON.stringify(row));
  });

  it('marks queued, completed, and failed runs distinctly', () => {
    const { component } = panel([
      runView({ agentId: 'a1', description: 'oldest task', state: 'completed', endedAt: NOW - 1_000 }),
      runView({ agentId: 'a2', description: 'middle task', state: 'failed', endedAt: NOW - 1_000 }),
      runView({ agentId: 'a3', description: 'newest task', state: 'queued', startedAt: undefined }),
    ]);
    const out = component.render(200);
    const row = (name: string) => out.find((line) => line.includes(`${name} task`))!;
    assert.match(row('oldest'), /✓/);
    assert.match(row('middle'), /✗/);
    assert.match(row('newest'), /queued/);
    assert.doesNotMatch(row('newest'), /NaN|undefined/);
  });

  it('shows an empty state without runs', () => {
    const { component } = panel([]);
    const out = component.render(80);
    assert.ok(out.some((line) => /no agents/i.test(line)));
  });

  it('shows the key help, including esc', () => {
    const { component } = panel(THREE);
    assert.ok(component.render(200).some((line) => /esc/i.test(line)));
  });

  for (const width of [12, 40, 80]) {
    it(`never exceeds the width (${width})`, () => {
      const runs = THREE.map((run) => ({ ...run, description: `${run.description} with a very long description indeed` }));
      for (const { component } of [panel(runs), panel([])]) {
        for (const line of component.render(width)) {
          assert.ok(line.length <= width, `${JSON.stringify(line)} exceeds ${width}`);
        }
      }
    });
  }
});

describe('agents panel table layout', () => {
  const TABLE = [
    runView({
      agentId: 'a1',
      description: 'oldest task',
      state: 'completed',
      startedAt: NOW - 70_000,
      endedAt: NOW - 6_000,
      contextTokens: 123_000,
    }),
    runView({
      agentId: 'a2',
      description: 'middle task',
      background: true,
      state: 'running',
      toolCalls: 12,
      contextTokens: 23_500,
      contextWindow: 100_000,
      usage: { input: 1_500, output: 999, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }),
    runView({ agentId: 'a3', type: 'reviewer', description: 'newest task', state: 'queued', startedAt: undefined }),
  ];

  it('lays every row out in the same columns, joined by two spaces', () => {
    const { component } = panel(TABLE);
    assert.deepEqual(rowsOf(component.render(200)), [
      tableRow('›', '○', 'reviewer', MODEL, 'newest task     ', 'queued'),
      tableRow(' ', '●', 'explore ', MODEL, 'middle task (bg)', '12 tools', ' 24k/100k '.padStart(11), '48s', '↑1.5k ↓ 999'),
      tableRow(' ', '✓', 'explore ', MODEL, 'oldest task     ', 'done', '123k'.padStart(11), '1m04s'),
    ]);
  });

  it('has no middle dot in a run row', () => {
    for (const row of rowsOf(panel(TABLE).component.render(200))) assert.doesNotMatch(row, /·/);
  });

  for (const state of ['failed', 'stopped', 'interrupted'] as const) {
    it(`shows a ${state} run with its state as the status`, () => {
      const { component } = panel([runView({ state, startedAt: NOW - 10_000, endedAt: NOW - 1_000 })]);
      assert.deepEqual(rowsOf(component.render(200)), [tableRow('›', '✗', 'explore', MODEL, 'Find auth code', state, NO_CONTEXT, '9s')]);
    });
  }

  it('shows the tool count of a starting run', () => {
    const { component } = panel([runView({ state: 'starting', toolCalls: 3 })]);
    assert.deepEqual(rowsOf(component.render(200)), [tableRow('›', '●', 'explore', MODEL, 'Find auth code', '3 tools', NO_CONTEXT, '48s')]);
  });

  it('draws the context reading as an inverse-video chip in the footer band colors', () => {
    const { component } = panel(
      [
        runView({ agentId: 'a1', description: 'oldest task', contextTokens: 15_500, contextWindow: 100_000 }),
        runView({ agentId: 'a2', description: 'newest task', contextTokens: 60_500, contextWindow: 100_000 }),
      ],
      { theme: recordingTheme },
    );
    const lines = component.render(200);
    const low = lines.find((line) => line.includes('oldest task'))!;
    const high = lines.find((line) => line.includes('newest task'))!;
    assert.ok(low.includes('<success>\x1b[7m 16k/100k \x1b[27m</>'), JSON.stringify(low));
    assert.ok(high.includes('<error>\x1b[7m 61k/100k \x1b[27m</>'), JSON.stringify(high));
    for (const line of [low, high]) assert.doesNotMatch(line, /[█░%]/);
  });

  it('keeps the right-hand columns at one offset on every row of a narrow terminal', () => {
    const runs = [
      runView({ agentId: 'a1', description: `oldest task ${'x'.repeat(200)}`, contextTokens: 123_000 }),
      runView({ agentId: 'a2', type: 'reviewer', description: 'middle task', state: 'completed', endedAt: NOW - 1_000 }),
      runView({ agentId: 'a3', description: 'newest task', state: 'queued', startedAt: undefined }),
    ];
    const rows = rowsOf(panel(runs).component.render(105));
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.length, 105, JSON.stringify(row));
      assert.ok(row.endsWith('  ↑ 31k ↓2.0k'), JSON.stringify(row));
    }
    assert.ok(rows[1]!.endsWith(`  done         ${NO_CONTEXT}     47s  ↑ 31k ↓2.0k`), JSON.stringify(rows[1]));
    assert.ok(rows[2]!.endsWith(`  ${'0 tools'.padEnd(11)}  ${'123k'.padStart(11)}     48s  ↑ 31k ↓2.0k`), JSON.stringify(rows[2]));
  });

  it('drops the usage column on every row when it would leave the description under 20 cells', () => {
    const runs = [
      runView({ agentId: 'a1', description: `oldest task ${'x'.repeat(200)}` }),
      runView({ agentId: 'a2', description: 'newest task', state: 'queued', startedAt: undefined }),
    ];
    const rows = rowsOf(panel(runs).component.render(85));
    for (const row of rows) assert.doesNotMatch(row, /[↑↓]/);
    assert.equal(rows[1]!.length, 85, JSON.stringify(rows[1]));
    assert.ok(rows[1]!.startsWith('  ● explore  stub/model  oldest task xxxxxxxxxxxx'), JSON.stringify(rows[1]));
    assert.ok(rows[1]!.endsWith(`  0 tools      ${NO_CONTEXT}     48s`), JSON.stringify(rows[1]));
  });

  it('keeps the usage column on a narrow terminal when every description is short', () => {
    const rows = rowsOf(panel([runView({ description: 'short' })]).component.render(80));
    assert.ok(rows[0]!.endsWith('  ↑ 31k ↓2.0k'), JSON.stringify(rows[0]));
    assert.match(rows[0]!, /short/);
  });

  it('sizes the description column by every run, so the columns do not move when the panel scrolls', () => {
    const widest = 'the widest description of all';
    const runs = [
      runView({ agentId: 'a1', description: widest }),
      ...[2, 3, 4, 5].map((n) => runView({ agentId: `a${n}`, description: `task ${n}` })),
    ];
    const { component } = panel(runs, { rows: 6 });
    const usageColumns = () => rowsOf(component.render(120)).map((row) => row.indexOf('↑'));
    const offset =
      '› ● explore  '.length +
      MODEL.length +
      '  '.length +
      widest.length +
      '  '.length +
      11 +
      '  '.length +
      11 +
      '  '.length +
      6 +
      '  '.length;
    assert.deepEqual(usageColumns(), [offset, offset]);
    for (let i = 0; i < 4; i++) component.handleInput!(KEYS.down);
    assert.equal(component.selectedAgentId, 'a1');
    assert.deepEqual(usageColumns(), [offset, offset]);
  });

  it('keeps the description column as wide as the widest description it has seen', () => {
    const { component, registry } = panel([
      runView({ agentId: 'a1', description: 'steady task' }),
      runView({ agentId: 'a2', description: 'a description that is quite wide', toolCalls: 9 }),
    ]);
    const usageColumns = () => rowsOf(component.render(120)).map((row) => row.indexOf('↑'));
    const before = usageColumns();
    assert.equal(before[0], before[1]);
    registry.update([
      runView({ agentId: 'a1', description: 'steady task' }),
      runView({ agentId: 'a2', description: 'narrow', toolCalls: 10, contextTokens: 5_000, contextWindow: 100_000 }),
    ]);
    assert.deepEqual(usageColumns(), before);
  });

  it('draws only the selected description in bold', () => {
    const { component } = panel(TABLE.slice(1), { theme: recordingTheme });
    const lines = component.render(200);
    assert.match(lines.find((line) => line.includes('newest task'))!, /\[b\]newest task *\[\/b\]/);
    assert.doesNotMatch(lines.find((line) => line.includes('middle task'))!, /\[b\]/);
  });

  it('styles the type as accent, a queued status as warning, and the other cells right of the description as muted', () => {
    const { component } = panel(TABLE, { theme: recordingTheme });
    const lines = component.render(400);
    assert.deepEqual(
      lines.slice(1, -1).map((line) => unmarked(line)),
      rowsOf(panel(TABLE).component.render(400)),
    );
    const row = (name: string) => lines.find((line) => line.includes(`${name} task`))!;
    assert.deepEqual(colorsOf(row('newest'), 'reviewer'), ['accent']);
    assert.deepEqual(colorsOf(row('newest'), 'queued'), ['warning']);
    assert.deepEqual(colorsOf(row('newest'), '↑ 31k ↓2.0k'), ['muted']);
    assert.deepEqual(colorsOf(row('middle'), '12 tools'), ['muted']);
    assert.deepEqual(colorsOf(row('middle'), '48s'), ['muted']);
    assert.deepEqual(colorsOf(row('middle'), '↑1.5k ↓ 999'), ['muted']);
    assert.deepEqual(colorsOf(row('oldest'), 'done'), ['muted']);
    assert.deepEqual(colorsOf(row('oldest'), '123k'), ['muted']);
    assert.deepEqual(colorsOf(row('oldest'), '1m04s'), ['muted']);
  });

  it('draws the mark of a running run in one color at every second', () => {
    for (const now of [NOW, NOW + 1_000]) {
      const { component } = panel([runView({ state: 'running' })], { theme: recordingTheme, now });
      assert.ok(component.render(200)[1]!.includes('<success>●</>'), `at ${now}`);
    }
  });

  it('starts no timer by rendering', (t) => {
    const timers = (['setInterval', 'setTimeout', 'setImmediate'] as const).map((name) => t.mock.method(globalThis, name));
    const { component } = panel(TABLE);
    component.render(200);
    component.render(200);
    for (const timer of timers) assert.equal(timer.mock.callCount(), 0);
  });
});

describe('agents panel selection', () => {
  it('selects the newest run first', () => {
    assert.equal(panel(THREE).component.selectedAgentId, 'a3');
  });

  it('has no selection without runs', () => {
    assert.equal(panel([]).component.selectedAgentId, undefined);
  });

  it('starts on the given run when it exists', () => {
    assert.equal(panel(THREE, { selectedAgentId: 'a1' }).component.selectedAgentId, 'a1');
    assert.equal(panel(THREE, { selectedAgentId: 'gone' }).component.selectedAgentId, 'a3');
  });

  it('moves with the select keys and wraps', () => {
    const { component, renders } = panel(THREE);
    component.handleInput!(KEYS.down);
    assert.equal(component.selectedAgentId, 'a2');
    component.handleInput!(KEYS.down);
    assert.equal(component.selectedAgentId, 'a1');
    component.handleInput!(KEYS.down);
    assert.equal(component.selectedAgentId, 'a3');
    component.handleInput!(KEYS.up);
    assert.equal(component.selectedAgentId, 'a1');
    assert.ok(renders() >= 4);
  });

  it('draws the selected row differently from the others', () => {
    const { component } = panel(THREE);
    const before = component.render(120);
    component.handleInput!(KEYS.down);
    component.invalidate();
    const after = component.render(120);
    const row = (lines: readonly string[], name: string) => lines.find((line) => line.includes(`${name} task`));
    assert.notEqual(row(before, 'newest'), row(after, 'newest'));
    assert.notEqual(row(before, 'middle'), row(after, 'middle'));
    assert.equal(row(before, 'oldest'), row(after, 'oldest'));
  });

  it('ignores the select keys without runs', () => {
    const { component } = panel([]);
    component.handleInput!(KEYS.down);
    component.handleInput!(KEYS.up);
    assert.equal(component.selectedAgentId, undefined);
  });
});

describe('agents panel actions', () => {
  it('Enter hands the selected run to the viewer', () => {
    const { component, results } = panel(THREE);
    component.handleInput!(KEYS.down);
    component.handleInput!(KEYS.enter);
    assert.deepEqual(results, [{ action: 'open', agentId: 'a2' }]);
  });

  it('Enter does nothing without runs', () => {
    const { component, results } = panel([]);
    component.handleInput!(KEYS.enter);
    assert.deepEqual(results, []);
  });

  it('Esc closes the panel', () => {
    const { component, results } = panel(THREE);
    component.handleInput!(KEYS.escape);
    assert.deepEqual(results, [{ action: 'close' }]);
  });

  it('Esc closes an empty panel', () => {
    const { component, results } = panel([]);
    component.handleInput!(KEYS.escape);
    assert.deepEqual(results, [{ action: 'close' }]);
  });

  for (const state of ['queued', 'starting', 'running'] as const) {
    it(`x stops a ${state} run and keeps the panel open`, () => {
      const { component, registry, results } = panel([runView({ agentId: 'a1', state })]);
      component.handleInput!('x');
      assert.deepEqual(registry.stopped, ['a1']);
      assert.deepEqual(results, []);
    });
  }

  for (const state of ['completed', 'failed', 'stopped', 'interrupted'] as const) {
    it(`x does nothing on a ${state} run`, () => {
      const { component, registry } = panel([runView({ agentId: 'a1', state, endedAt: NOW - 1_000 })]);
      component.handleInput!('x');
      assert.deepEqual(registry.stopped, []);
    });
  }

  it('x stops the selected run', () => {
    const runs = [runView({ agentId: 'a1', state: 'running' }), runView({ agentId: 'a2', state: 'running' })];
    const { component, registry } = panel(runs);
    component.handleInput!(KEYS.down);
    component.handleInput!('x');
    assert.deepEqual(registry.stopped, ['a1']);
  });

  it('x survives a rejected stop', async () => {
    const { component, registry } = panel([runView({ agentId: 'a1', state: 'running' })]);
    registry.stop = () => Promise.reject(new Error('boom'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      component.handleInput!('x');
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  });

  for (const state of ['starting', 'running'] as const) {
    it(`b moves a ${state} foreground run to the background and keeps the panel open`, () => {
      const { component, registry, results } = panel([runView({ agentId: 'a1', state, background: false })]);
      component.handleInput!('b');
      assert.deepEqual(registry.backgrounded, ['a1']);
      assert.deepEqual(results, []);
    });
  }

  it('b does nothing on a background, queued, or finished run', () => {
    for (const run of [
      runView({ agentId: 'a1', state: 'running', background: true }),
      runView({ agentId: 'a1', state: 'queued', startedAt: undefined }),
      runView({ agentId: 'a1', state: 'completed', endedAt: NOW - 1_000 }),
    ]) {
      const { component, registry } = panel([run]);
      component.handleInput!('b');
      assert.deepEqual(registry.backgrounded, [], `${run.state} background=${run.background}`);
    }
  });

  it('x and b do nothing without runs', () => {
    const { component, registry, results } = panel([]);
    component.handleInput!('x');
    component.handleInput!('b');
    assert.deepEqual(registry.stopped, []);
    assert.deepEqual(registry.backgrounded, []);
    assert.deepEqual(results, []);
  });
});

describe('agents panel registry changes', () => {
  it('re-renders when the registry changes', (t) => {
    t.after(() => mock.timers.reset());
    enableMockTimers();
    const { component, registry, renders } = panel(THREE);
    assert.deepEqual(order(component.render(120)), ['newest', 'middle', 'oldest']);
    const before = renders();
    registry.update([...THREE, runView({ agentId: 'a4', description: 'added task', state: 'queued', startedAt: undefined })]);
    mock.timers.tick(1_000);
    assert.ok(renders() > before);
    assert.deepEqual(order(component.render(120)), ['added', 'newest', 'middle', 'oldest']);
  });

  it('keeps the selection on the same run when a newer run is added', () => {
    const { component, registry } = panel(THREE);
    component.handleInput!(KEYS.down);
    assert.equal(component.selectedAgentId, 'a2');
    registry.update([...THREE, runView({ agentId: 'a4', description: 'added task' })]);
    assert.equal(component.selectedAgentId, 'a2');
  });

  it('shows a state change of a listed run', () => {
    const { component, registry } = panel([runView({ agentId: 'a1', description: 'middle task', state: 'running' })]);
    assert.match(component.render(120).find((line) => line.includes('middle task'))!, /●/);
    registry.update([runView({ agentId: 'a1', description: 'middle task', state: 'completed', endedAt: NOW })]);
    assert.match(component.render(120).find((line) => line.includes('middle task'))!, /✓/);
  });

  it('selects the first run once runs appear in an empty panel', () => {
    const { component, registry } = panel([]);
    registry.update([runView({ agentId: 'a1' })]);
    assert.equal(component.selectedAgentId, 'a1');
  });

  it('unsubscribes on dispose', () => {
    const { component, registry, renders } = panel(THREE);
    assert.equal(registry.listenerCount(), 1);
    component.dispose();
    assert.equal(registry.listenerCount(), 0);
    const before = renders();
    registry.update(THREE);
    assert.equal(renders(), before);
  });
});

describe('agents panel model column budget', () => {
  // A child reports its model, so a label can take up to 256 cells.
  const LONG_MODEL = 'm'.repeat(256);

  it('keeps the status, context and elapsed time of every row at 80 columns beside a 256-cell model', () => {
    const runs = [
      runView({ agentId: 'a1', model: LONG_MODEL, toolCalls: 2, contextTokens: 23_500, contextWindow: 100_000 }),
      runView({ agentId: 'a2', description: 'Short one', state: 'completed', endedAt: NOW - 1_000 }),
    ];
    const rows = rowsOf(panel(runs).component.render(80));
    assert.equal(rows.length, 2);
    for (const row of rows) assert.ok(row.length <= 80, JSON.stringify(row));
    assert.ok(rows[0]!.includes(`  done         ${NO_CONTEXT}     47s`), JSON.stringify(rows[0]));
    assert.ok(rows[1]!.includes(`  ${'2 tools'.padEnd(11)}  ${' 24k/100k '.padStart(11)}     48s`), JSON.stringify(rows[1]));
    assert.match(rows[1]!, /m…/);
  });

  it('cuts the model before the status, context or elapsed time at 70 columns', () => {
    const runs = [
      runView({ agentId: 'a1', model: LONG_MODEL, toolCalls: 2, contextTokens: 23_500, contextWindow: 100_000 }),
      runView({ agentId: 'a2', description: 'Short one', state: 'completed', endedAt: NOW - 1_000 }),
    ];
    for (const width of [70, 60]) {
      const rows = rowsOf(panel(runs).component.render(width));
      for (const row of rows) assert.ok(row.length <= width, `${width}: ${JSON.stringify(row)}`);
      assert.ok(rows[0]!.endsWith(`done         ${NO_CONTEXT}     47s`), `${width}: ${JSON.stringify(rows[0])}`);
      assert.ok(rows[1]!.endsWith(`${'2 tools'.padEnd(11)}  ${' 24k/100k '.padStart(11)}     48s`), `${width}: ${JSON.stringify(rows[1])}`);
    }
  });

  it('narrows the model column when the widest model gets shorter', () => {
    const steady = runView({ agentId: 'a1', description: 'steady task' });
    const { component, registry } = panel([steady, runView({ agentId: 'a2', description: 'other task', model: 'x'.repeat(40) })]);
    const usageColumns = () => rowsOf(component.render(200)).map((row) => row.indexOf('↑'));
    const wide = usageColumns();
    registry.update([steady, runView({ agentId: 'a2', description: 'other task', toolCalls: 1 })]);
    const expected = rowsOf(panel([steady, runView({ agentId: 'a2', description: 'other task', toolCalls: 1 })]).component.render(200)).map(
      (row) => row.indexOf('↑'),
    );
    assert.deepEqual(usageColumns(), expected);
    assert.ok(expected[0]! < wide[0]!);
  });
});
