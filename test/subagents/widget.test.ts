import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { colorsOf, recordingTheme, unmarked } from './fixtures/recording-theme.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';

registerPiStubs();
const { AGENTS_WIDGET_KEY, WIDGET_MAX_ROWS, WIDGET_RECENT_MS, agentRows, createAgentsWidget, statusIcon, widgetLines } = await import(
  '../../extensions/subagents/ui/widget.ts'
);

const HINT = 'alt+a agents';

/** Without a second argument the hint is shown; an explicit `undefined` omits it. */
const lines = (runs: Parameters<typeof widgetLines>[0], ...hint: [hint?: string | undefined]) =>
  widgetLines(runs, { now: NOW, hint: hint.length ? hint[0] : HINT, theme: plainTheme });

/** The lines without a theme, as RPC mode sends them. */
const plainLines = (runs: Parameters<typeof widgetLines>[0], options: { now?: number; width?: number; hint?: string } = {}) =>
  widgetLines(runs, { now: NOW, ...options })!;

/** The width of the context column: `<used>/<window>`, right-aligned. */
const CONTEXT_WIDTH = 11;

/** The context cell of a run whose context tokens are unknown. */
const NO_CONTEXT = '–'.padStart(CONTEXT_WIDTH);

/** The model of `runView()`, shown whole in the model column. */
const MODEL = 'stub/model';

/** A widget row as the table lays it out: cells joined by two spaces, the elapsed time right-aligned in six cells. */
const tableRow = (
  icon: string,
  type: string,
  model: string,
  description: string,
  status: string,
  context = NO_CONTEXT,
  elapsed = '',
  note?: string,
) => ` ${icon} ${type}  ${model}  ${description}  ${status}  ${context}  ${elapsed.padStart(6)}${note === undefined ? '' : `  ${note}`}`;

describe('widget constants', () => {
  it('uses the subagents widget key, five rows, and a 30 second window for finished runs', () => {
    assert.equal(AGENTS_WIDGET_KEY, 'subagents');
    assert.equal(WIDGET_MAX_ROWS, 5);
    assert.equal(WIDGET_RECENT_MS, 30_000);
  });
});

describe('widget visibility', () => {
  it('is hidden without runs', () => {
    assert.equal(lines([]), undefined);
  });

  it('is hidden when every run finished 30 seconds ago or earlier', () => {
    const runs = [
      runView({ agentId: 'a1', state: 'completed', endedAt: NOW - 30_000 }),
      runView({ agentId: 'a2', state: 'failed', endedAt: NOW - 90_000 }),
    ];
    assert.equal(lines(runs), undefined);
  });

  it('shows a run that finished less than 30 seconds ago', () => {
    const out = lines([runView({ state: 'completed', startedAt: NOW - 60_000, endedAt: NOW - 29_999 })]);
    assert.ok(out);
    assert.equal(out.length, 1);
  });

  it('hides a terminal run without an end time, such as a restored interrupted run', () => {
    assert.equal(lines([runView({ state: 'interrupted', startedAt: undefined, endedAt: undefined })]), undefined);
  });

  it('shows queued, starting, and running runs regardless of age', () => {
    const runs = [
      runView({ agentId: 'a1', state: 'queued', startedAt: undefined }),
      runView({ agentId: 'a2', state: 'starting', startedAt: NOW - 3_600_000 }),
      runView({ agentId: 'a3', state: 'running', startedAt: NOW - 3_600_000 }),
    ];
    assert.equal(lines(runs)?.length, 3);
  });
});

describe('widget rows', () => {
  it('shows a running run with its status, type, description, tool count, and elapsed time', () => {
    const [row] = lines([runView({ state: 'running', toolCalls: 12 })], undefined)!;
    assert.equal(row, tableRow('●', 'explore', MODEL, 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
  });

  it('shows a starting run as running', () => {
    const [row] = lines([runView({ state: 'starting', toolCalls: 0 })], undefined)!;
    assert.equal(row, tableRow('●', 'explore', MODEL, 'Find auth code', '0 tools', NO_CONTEXT, '48s'));
  });

  it('marks a background run', () => {
    const [row] = lines([runView({ type: 'reviewer', description: 'Review the diff', background: true, toolCalls: 3 })], undefined)!;
    assert.match(row!, /Review the diff \(bg\)/);
    assert.match(row!, /3 tools/);
  });

  it('shows a queued run as queued, without a tool count or elapsed time', () => {
    const [row] = lines([runView({ state: 'queued', startedAt: undefined })], undefined)!;
    assert.equal(row!.trimEnd(), tableRow('○', 'explore', MODEL, 'Find auth code', 'queued').trimEnd());
    assert.doesNotMatch(row!, /tools/);
    assert.doesNotMatch(row!, /NaN|undefined/);
  });

  it('shows a completed run as done with its total duration', () => {
    const [row] = lines(
      [runView({ state: 'completed', description: 'Map the routes', startedAt: NOW - 70_000, endedAt: NOW - 6_000 })],
      undefined,
    )!;
    assert.equal(row, tableRow('✓', 'explore', MODEL, 'Map the routes', 'done', NO_CONTEXT, '1m04s'));
  });

  for (const state of ['failed', 'stopped', 'interrupted'] as const) {
    it(`shows a ${state} run with a failure mark and its state`, () => {
      const [row] = lines([runView({ state, startedAt: NOW - 10_000, endedAt: NOW - 1_000 })], undefined)!;
      assert.equal(row, tableRow('✗', 'explore', MODEL, 'Find auth code', state, NO_CONTEXT, '9s'));
    });
  }

  it('aligns the description column across rows of different types', () => {
    const out = lines(
      [
        runView({ agentId: 'a1', type: 'explore', description: 'Find auth code' }),
        runView({ agentId: 'a2', type: 'reviewer', description: 'Review the diff' }),
      ],
      undefined,
    )!;
    assert.equal(out[0]!.indexOf('Find auth code'), out[1]!.indexOf('Review the diff'));
  });

  it('lists active runs before recently finished ones, each in registry order', () => {
    const out = lines(
      [
        runView({ agentId: 'a1', description: 'first done', state: 'completed', endedAt: NOW - 1_000 }),
        runView({ agentId: 'a2', description: 'second running', state: 'running' }),
        runView({ agentId: 'a3', description: 'third queued', state: 'queued', startedAt: undefined }),
      ],
      undefined,
    )!;
    assert.deepEqual(
      out.map((line) => /first|second|third/.exec(line)?.[0]),
      ['second', 'third', 'first'],
    );
  });

  it('shows at most five rows, then the number of further runs', () => {
    const runs = Array.from({ length: 8 }, (_, i) => runView({ agentId: `a${i}`, description: `task ${i}` }));
    const out = lines(runs, undefined)!;
    assert.equal(out.length, 6);
    for (let i = 0; i < 5; i++) assert.match(out[i]!, new RegExp(`task ${i}\\b`));
    assert.match(out[5]!, /\+3 more/);
  });

  it('shows the panel hint once, on the last line', () => {
    const out = lines([runView({ agentId: 'a1' }), runView({ agentId: 'a2' })])!;
    assert.equal(out.filter((line) => line.includes(HINT)).length, 1);
    assert.ok(out[out.length - 1]!.includes(HINT));
  });

  it('shows the hint after the +N more line when rows are capped', () => {
    const runs = Array.from({ length: 7 }, (_, i) => runView({ agentId: `a${i}` }));
    const out = lines(runs)!;
    assert.match(out[out.length - 1]!, /\+2 more/);
    assert.ok(out[out.length - 1]!.includes(HINT));
  });

  it('shows no hint without a shortcut', () => {
    const out = widgetLines([runView()], { now: NOW, theme: plainTheme })!;
    assert.ok(out.every((line) => !line.includes(HINT)));
  });
});

describe('widget table layout', () => {
  const TABLE = [
    runView({ agentId: 'a1', toolCalls: 12, contextTokens: 23_500, contextWindow: 100_000 }),
    runView({ agentId: 'a2', type: 'reviewer', description: 'Review the diff', background: true, state: 'queued', startedAt: undefined }),
    runView({
      agentId: 'a3',
      description: 'Map the routes',
      state: 'completed',
      startedAt: NOW - 70_000,
      endedAt: NOW - 6_000,
      contextTokens: 123_400,
    }),
  ];

  it('pads the type, description and status columns to their widest cell and joins columns with two spaces', () => {
    const out = plainLines(TABLE);
    assert.deepEqual(
      out.map((line) => line.trimEnd()),
      [
        tableRow('●', 'explore ', MODEL, 'Find auth code      ', '12 tools', ' 24k/100k '.padStart(CONTEXT_WIDTH), '48s'),
        tableRow('○', 'reviewer', MODEL, 'Review the diff (bg)', 'queued  ').trimEnd(),
        tableRow('✓', 'explore ', MODEL, 'Map the routes      ', 'done    ', '123k'.padStart(CONTEXT_WIDTH), '1m04s'),
      ],
    );
  });

  it('draws the same table with a theme', () => {
    const themed = widgetLines(TABLE, { now: NOW, theme: plainTheme })!.map((line) => stripVTControlCharacters(line).trimEnd());
    assert.deepEqual(
      themed,
      plainLines(TABLE).map((line) => line.trimEnd()),
    );
  });

  it('has no middle dot between columns', () => {
    const lingering = runView({ agentId: 'a4', state: 'failed', endedAt: NOW - 1_000, lingeringPids: [7] });
    for (const line of plainLines([...TABLE, lingering], { hint: HINT })) assert.doesNotMatch(line, /·/);
  });

  it('sizes the columns by the shown rows, not by the runs behind +N more', () => {
    const five = Array.from({ length: 5 }, (_, i) => runView({ agentId: `a${i}`, description: `task ${i}` }));
    const hidden = runView({
      agentId: 'a9',
      type: 'a-very-wide-agent-type',
      description: 'a description wider than every shown one',
      toolCalls: 12_345,
    });
    assert.deepEqual(plainLines([...five, hidden]).slice(0, 5), plainLines(five));
  });

  it('right-aligns the elapsed time in six cells', () => {
    const out = plainLines([runView({ agentId: 'a1', startedAt: NOW - 9_000 }), runView({ agentId: 'a2', startedAt: NOW - 7_500_000 })]);
    assert.ok(out[0]!.endsWith(`  ${NO_CONTEXT}      9s`), JSON.stringify(out[0]));
    assert.ok(out[1]!.endsWith(`  ${NO_CONTEXT}   2h05m`), JSON.stringify(out[1]));
    assert.equal(out[0]!.length, out[1]!.length);
  });

  it('styles the type as accent and the status and elapsed time as muted', () => {
    const [row] = widgetLines([runView({ toolCalls: 12 })], { now: NOW, theme: recordingTheme })!;
    assert.equal(unmarked(row!), tableRow('●', 'explore', MODEL, 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
    assert.deepEqual(colorsOf(row!, 'explore'), ['accent']);
    assert.deepEqual(colorsOf(row!, '12 tools'), ['muted']);
    assert.deepEqual(colorsOf(row!, '48s'), ['muted']);
  });
});

describe('widget lingering note', () => {
  const NOTE = 'process 4242, 4243 may still be alive, holding its slot';

  it('follows the elapsed column of an ended run whose process may still be alive', () => {
    const [row] = plainLines([runView({ state: 'failed', startedAt: NOW - 10_000, endedAt: NOW - 1_000, lingeringPids: [4242, 4243] })]);
    assert.equal(row, tableRow('✗', 'explore', MODEL, 'Find auth code', 'failed', NO_CONTEXT, '9s', NOTE));
  });

  it('does not widen the status column', () => {
    const out = plainLines([
      runView({ agentId: 'a1', toolCalls: 3 }),
      runView({ agentId: 'a2', state: 'stopped', startedAt: NOW - 10_000, endedAt: NOW - 1_000, lingeringPids: [4242, 4243] }),
    ]);
    assert.deepEqual(out, [
      tableRow('●', 'explore', MODEL, 'Find auth code', '3 tools', NO_CONTEXT, '48s'),
      tableRow('✗', 'explore', MODEL, 'Find auth code', 'stopped', NO_CONTEXT, '9s', NOTE),
    ]);
  });

  it('keeps the run shown however long ago it ended', () => {
    const out = plainLines([runView({ state: 'failed', startedAt: NOW - 100_000, endedAt: NOW - 90_000, lingeringPids: [7] })]);
    assert.equal(out.length, 1);
    assert.ok(out[0]!.endsWith('  process 7 may still be alive, holding its slot'), JSON.stringify(out[0]));
  });

  it('is not shown on an active run', () => {
    const [row] = plainLines([runView({ state: 'running', toolCalls: 1, lingeringPids: [7] })]);
    assert.equal(row, tableRow('●', 'explore', MODEL, 'Find auth code', '1 tools', NO_CONTEXT, '48s'));
  });

  it('is muted', () => {
    const [row] = widgetLines([runView({ state: 'failed', startedAt: NOW - 10_000, endedAt: NOW - 1_000, lingeringPids: [7] })], {
      now: NOW,
      theme: recordingTheme,
    })!;
    assert.deepEqual(colorsOf(row!, 'process 7 may still be alive, holding its slot'), ['muted']);
    assert.deepEqual(colorsOf(row!, 'failed'), ['muted']);
  });
});

describe('widget model column', () => {
  it('shows the model without a leading claude-', () => {
    const [row] = plainLines([runView({ toolCalls: 12, model: 'claude-haiku-4-5' })]);
    assert.equal(row, tableRow('●', 'explore', 'haiku-4-5', 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
  });

  it('shows – for a run without a model', () => {
    const [row] = plainLines([runView({ toolCalls: 12, model: undefined })]);
    assert.equal(row, tableRow('●', 'explore', '–', 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
  });

  it('pads the model column to its widest cell', () => {
    const out = plainLines([
      runView({ agentId: 'a1', toolCalls: 1, model: 'claude-sonnet-4-5' }),
      runView({ agentId: 'a2', toolCalls: 1, model: undefined }),
    ]);
    assert.deepEqual(out, [
      tableRow('●', 'explore', 'sonnet-4-5', 'Find auth code', '1 tools', NO_CONTEXT, '48s'),
      tableRow('●', 'explore', '–         ', 'Find auth code', '1 tools', NO_CONTEXT, '48s'),
    ]);
  });

  it('shows the model the child reported for a run started without a model', () => {
    const [row] = plainLines([runView({ toolCalls: 12, model: undefined, displayModel: 'claude-haiku-4-5' })]);
    assert.equal(row, tableRow('●', 'explore', 'haiku-4-5', 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
  });

  it('shows the display model rather than the override once they differ', () => {
    const [row] = plainLines([runView({ toolCalls: 12, model: 'claude-opus-4-1', displayModel: 'claude-haiku-4-5' })]);
    assert.equal(row, tableRow('●', 'explore', 'haiku-4-5', 'Find auth code', '12 tools', NO_CONTEXT, '48s'));
  });

  it('draws a model with control characters on one line', () => {
    const [row] = plainLines([runView({ toolCalls: 1, model: 'claude-\x1b[2Jhaiku\nx' })]);
    assert.doesNotMatch(row!, /[\u0000-\u001f\u007f-\u009f]/);
  });
});

describe('widget context column', () => {
  const contextOf = (
    contextTokens: number | undefined,
    contextWindow: number | undefined,
    theme?: Parameters<typeof widgetLines>[1]['theme'],
  ) => {
    const [row] = widgetLines([runView({ toolCalls: 12, contextTokens, contextWindow })], { now: NOW, theme })!;
    const prefix = ` ● explore  ${MODEL}  Find auth code  12 tools  `;
    const suffix = '     48s';
    const plain = stripVTControlCharacters(unmarked(row!));
    assert.ok(plain.startsWith(prefix) && plain.endsWith(suffix), JSON.stringify(plain));
    return { row: row!, cell: plain.slice(prefix.length, plain.length - suffix.length) };
  };

  for (const [tokens, window, expected] of [
    [23_500, 100_000, '24k/100k'],
    [100_000, 100_000, '100k/100k'],
    [150_000, 100_000, '150k/100k'],
    [500, 100_000, '500/100k'],
    [47_000, 200_000, '47k/200k'],
    [142_000, 1_000_000, '142k/1.0M'],
  ] as const) {
    it(`shows ${tokens} of ${window} tokens as the chip " ${expected} ", right-aligned`, () => {
      assert.equal(contextOf(tokens, window).cell, ` ${expected} `.padStart(CONTEXT_WIDTH));
    });
  }

  for (const [tokens, expected] of [
    [123_400, '123k'],
    [999, '999'],
    [1_500_000, '1.5M'],
  ] as const) {
    it(`shows ${tokens} tokens of an unknown window as the right-aligned count "${expected}"`, () => {
      assert.equal(contextOf(tokens, undefined).cell, expected.padStart(CONTEXT_WIDTH));
    });
  }

  it('is a right-aligned – while the context tokens are unknown', () => {
    assert.equal(contextOf(undefined, undefined).cell, NO_CONTEXT);
    assert.equal(contextOf(undefined, 200_000).cell, NO_CONTEXT);
  });

  it('draws no bar', () => {
    assert.doesNotMatch(contextOf(60_500, 100_000).row, /[█░%]/);
  });

  it('is equally wide in every row, so the elapsed column stays aligned', () => {
    const out = plainLines([
      runView({ agentId: 'a1', contextTokens: 23_500, contextWindow: 100_000 }),
      runView({ agentId: 'a2', contextTokens: 123_400 }),
      runView({ agentId: 'a3' }),
      runView({ agentId: 'a4', contextTokens: 100_000, contextWindow: 100_000 }),
    ]);
    for (const line of out) assert.equal(line.length, out[0]!.length, JSON.stringify(line));
    for (const line of out) assert.ok(line.endsWith('     48s'), JSON.stringify(line));
  });

  for (const [pct, band] of [
    [100, 'error'],
    [50, 'error'],
    [49, 'warning'],
    [30, 'warning'],
    [29, 'warning'],
    [20, 'warning'],
    [19, 'success'],
    [0, 'success'],
  ] as const) {
    it(`draws ${pct}% as an inverse-video chip inside the footer band color ${band}`, () => {
      const { row, cell } = contextOf(pct * 1_000 + 500, 100_000, recordingTheme);
      assert.ok(row.includes(`<${band}>\x1b[7m ${cell.trim()} \x1b[27m</>`), JSON.stringify(row));
    });
  }

  it('turns inverse video off in a chip cut to the column', () => {
    const { row } = contextOf(1e308, 1e308, recordingTheme);
    const open = row.lastIndexOf('\x1b[7m');
    assert.ok(open >= 0, `no chip in ${JSON.stringify(row)}`);
    assert.match(row.slice(open + '\x1b[7m'.length), /\x1b\[(?:0|27)?m/, JSON.stringify(row));
  });

  it('draws the token count of an unknown window as muted, without band colors', () => {
    const { row, cell } = contextOf(123_400, undefined, recordingTheme);
    assert.equal(cell, '123k'.padStart(CONTEXT_WIDTH));
    assert.deepEqual(colorsOf(row, '123k'), ['muted']);
    assert.ok(!row.includes('\x1b'), JSON.stringify(row));
  });

  it('draws the – of unknown context tokens dim', () => {
    const { row } = contextOf(undefined, undefined, recordingTheme);
    assert.deepEqual(colorsOf(row, '–'), ['dim']);
  });

  it('has no escape sequence without a theme', () => {
    for (const [tokens, window] of [
      [23_500, 100_000],
      [60_500, 100_000],
      [123_400, undefined],
      [undefined, undefined],
    ] as const) {
      const { row } = contextOf(tokens, window);
      assert.ok(!row.includes('\x1b'), JSON.stringify(row));
    }
  });
});

describe('widget width', () => {
  const LONG = 'A rather long description that goes on and on, well past what a narrow terminal can show';
  const RUNS = [
    runView({ agentId: 'a1', description: LONG, toolCalls: 12, contextTokens: 23_500, contextWindow: 100_000 }),
    runView({ agentId: 'a2', description: 'Short one', toolCalls: 3 }),
  ];

  it('shrinks the description column to the given width, keeping the columns to its right', () => {
    const out = plainLines(RUNS, { width: 70 });
    assert.equal(out.length, 2);
    for (const line of out) assert.equal(line.length, 70, JSON.stringify(line));
    assert.ok(out[0]!.startsWith(' ● explore  stub/model  A rather long'), JSON.stringify(out[0]));
    assert.ok(out[0]!.endsWith('  12 tools    24k/100k      48s'), JSON.stringify(out[0]));
    assert.ok(out[1]!.startsWith(' ● explore  stub/model  Short one  '), JSON.stringify(out[1]));
    assert.ok(out[1]!.endsWith(`  3 tools   ${NO_CONTEXT}     48s`), JSON.stringify(out[1]));
  });

  it('truncates nothing without a width', () => {
    const out = plainLines(RUNS);
    assert.equal(out[0], tableRow('●', 'explore', MODEL, LONG, '12 tools', ' 24k/100k '.padStart(CONTEXT_WIDTH), '48s'));
    assert.equal(out[1], tableRow('●', 'explore', MODEL, 'Short one'.padEnd(LONG.length), '3 tools ', NO_CONTEXT, '48s'));
  });

  it('truncates nothing when the rows fit the width', () => {
    assert.deepEqual(plainLines(RUNS, { width: 400 }), plainLines(RUNS));
  });

  it('drops the hint when the last row has no room for it, keeping the elapsed column', () => {
    const out = plainLines(RUNS, { width: 70, hint: HINT });
    assert.deepEqual(out, plainLines(RUNS, { width: 70 }));
  });

  it('keeps the hint when the last row has room for it', () => {
    const short = [runView({ agentId: 'a1', toolCalls: 12 }), runView({ agentId: 'a2', description: 'Short one', toolCalls: 3 })];
    const fitted = plainLines(short)[1]!.length + 4 + HINT.length;
    assert.ok(plainLines(short, { width: fitted, hint: HINT })[1]!.endsWith(`     48s    ${HINT}`));
    assert.deepEqual(plainLines(short, { width: fitted - 1, hint: HINT }), plainLines(short));
  });

  it('shrinks the description column to leave room for a lingering note', () => {
    const note = 'process 4242 may still be alive, holding its slot';
    const lingering = runView({
      agentId: 'a3',
      description: LONG,
      state: 'failed',
      startedAt: NOW - 10_000,
      endedAt: NOW - 1_000,
      lingeringPids: [4242],
    });
    const out = plainLines([RUNS[0]!, lingering], { width: 110 });
    assert.equal(out[1]!.length, 110, JSON.stringify(out[1]));
    assert.ok(out[1]!.endsWith(`      9s  ${note}`), JSON.stringify(out[1]));
    assert.equal(out[0]!.indexOf('12 tools'), out[1]!.indexOf('failed'));
  });
});

describe('status mark', () => {
  const MARKS = [
    ['queued', '○', 'warning'],
    ['starting', '●', 'success'],
    ['running', '●', 'success'],
    ['completed', '✓', 'success'],
    ['failed', '✗', 'error'],
    ['stopped', '✗', 'muted'],
    ['interrupted', '✗', 'warning'],
  ] as const;

  for (const [state, glyph, color] of MARKS) {
    it(`of a ${state} run is ${glyph} in ${color}`, () => {
      assert.equal(statusIcon(runView({ state }), recordingTheme), `<${color}>${glyph}</>`);
    });

    it(`of a ${state} run is the bare ${glyph} without a theme, whatever the blink time`, () => {
      assert.equal(statusIcon(runView({ state }), undefined), glyph);
      assert.equal(statusIcon(runView({ state }), undefined, 1_000), glyph);
      assert.equal(statusIcon(runView({ state }), undefined, 2_000), glyph);
    });
  }

  for (const state of ['starting', 'running'] as const) {
    it(`of a ${state} run dims during odd seconds of the blink time`, () => {
      const run = runView({ state });
      for (const at of [0, 999, 2_000, 2_999]) assert.equal(statusIcon(run, recordingTheme, at), '<success>●</>', `at ${at}`);
      for (const at of [1_000, 1_999, 3_000]) assert.equal(statusIcon(run, recordingTheme, at), '<dim>●</>', `at ${at}`);
    });
  }

  for (const [state, glyph, color] of MARKS.filter(([state]) => state !== 'starting' && state !== 'running')) {
    it(`of a ${state} run does not blink`, () => {
      assert.equal(statusIcon(runView({ state }), recordingTheme, 1_000), `<${color}>${glyph}</>`);
    });
  }

  it('blinks in the widget with its clock', () => {
    const runs = [runView({ agentId: 'a1', state: 'running' }), runView({ agentId: 'a2', state: 'queued', startedAt: undefined })];
    const even = widgetLines(runs, { now: NOW, theme: recordingTheme })!;
    const odd = widgetLines(runs, { now: NOW + 1_000, theme: recordingTheme })!;
    assert.ok(even[0]!.includes('<success>●</>'), even[0]);
    assert.ok(odd[0]!.includes('<dim>●</>'), odd[0]);
    assert.ok(even[1]!.includes('<warning>○</>'), even[1]);
    assert.ok(odd[1]!.includes('<warning>○</>'), odd[1]);
  });

  it('keeps its glyph in plain lines at every second', () => {
    for (const now of [NOW, NOW + 1_000]) {
      const [row] = plainLines([runView({ toolCalls: 12 })], { now });
      assert.ok(row!.startsWith(' ● explore  '), JSON.stringify(row));
    }
  });
});

describe('widget plain lines (RPC mode)', () => {
  it('are unstyled without a theme', () => {
    const out = widgetLines([runView({ toolCalls: 2 }), runView({ agentId: 'a2', state: 'queued' })], {
      now: NOW,
      hint: HINT,
    })!;
    assert.equal(out.length, 2);
    assert.ok(out.every((line) => !line.includes('\x1b')));
    assert.match(out[0]!, /explore/);
  });

  it('are unstyled without a theme when rows show a context count with a window, a token count, and a lingering note', () => {
    const out = widgetLines(
      [
        runView({ agentId: 'a1', toolCalls: 2, contextTokens: 60_500, contextWindow: 100_000 }),
        runView({ agentId: 'a2', contextTokens: 123_400 }),
        runView({ agentId: 'a3', state: 'failed', endedAt: NOW - 1_000, lingeringPids: [7] }),
      ],
      { now: NOW + 1_000, hint: HINT },
    )!;
    assert.equal(out.length, 3);
    for (const line of out) assert.ok(!line.includes('\x1b'), JSON.stringify(line));
    assert.ok(out[0]!.includes('  61k/100k '), JSON.stringify(out[0]));
  });
});

describe('widget component', () => {
  function widget(runs: Parameters<typeof widgetLines>[0], now = NOW) {
    const registry = fakeRegistry(runs);
    let clock = now;
    const component = createAgentsWidget({ registry, now: () => clock, hint: HINT, theme: plainTheme });
    return { component, registry, setNow: (t: number) => (clock = t) };
  }

  it('renders the widget lines at a wide width', () => {
    const { component } = widget([runView({ toolCalls: 12 })]);
    const out = component.render(200);
    assert.equal(out.length, 1);
    assert.equal(out[0], `${tableRow('●', 'explore', MODEL, 'Find auth code', '12 tools', NO_CONTEXT, '48s')}    ${HINT}`);
  });

  it('renders no lines when nothing is shown', () => {
    const { component } = widget([]);
    assert.deepEqual(component.render(80), []);
  });

  for (const width of [10, 30, 60]) {
    it(`never exceeds the width (${width})`, () => {
      const runs = Array.from({ length: 7 }, (_, i) =>
        runView({ agentId: `a${i}`, description: `A rather long description of task number ${i}`, toolCalls: 120 }),
      );
      const out = widget(runs).component.render(width);
      assert.ok(out.length > 0);
      for (const line of out) assert.ok(line.length <= width, `${JSON.stringify(line)} exceeds ${width}`);
    });
  }

  it('shrinks the description to its render width, keeping the status, context and elapsed columns', () => {
    const runs = Array.from({ length: 7 }, (_, i) =>
      runView({ agentId: `a${i}`, description: `A rather long description of task number ${i}`, toolCalls: 120 }),
    );
    const out = widget(runs).component.render(75);
    assert.equal(out.length, 6);
    for (const line of out.slice(0, 4)) {
      assert.equal(line.length, 75, JSON.stringify(line));
      assert.ok(line.startsWith(' ● explore  stub/model  A rather long'), JSON.stringify(line));
      assert.ok(line.endsWith(`  120 tools  ${NO_CONTEXT}     48s`), JSON.stringify(line));
    }
  });

  it('keeps a context count within the width', () => {
    const runs = [runView({ description: 'A rather long description of the task at hand', contextTokens: 60_500, contextWindow: 100_000 })];
    for (const width of [10, 30, 60]) {
      for (const line of widget(runs).component.render(width)) {
        const cells = stripVTControlCharacters(line).length;
        assert.ok(cells <= width, `${cells} cells exceed ${width}: ${JSON.stringify(line)}`);
      }
    }
  });

  it('blinks the mark of a running run with the clock, and never the mark of an ended one', () => {
    const registry = fakeRegistry([
      runView({ agentId: 'a1', state: 'running' }),
      runView({ agentId: 'a2', state: 'completed', endedAt: NOW - 1_000 }),
    ]);
    let clock = NOW;
    const component = createAgentsWidget({ registry, now: () => clock, hint: HINT, theme: recordingTheme });
    const marks = () => component.render(400).map((line) => /<[a-z]+>[●✓]<\/>/.exec(line)?.[0]);
    assert.deepEqual(marks(), ['<success>●</>', '<success>✓</>']);
    clock = NOW + 1_000;
    assert.deepEqual(marks(), ['<dim>●</>', '<success>✓</>']);
    clock = NOW + 2_000;
    assert.deepEqual(marks(), ['<success>●</>', '<success>✓</>']);
  });

  it('starts no timer of its own', (t) => {
    const timers = (['setInterval', 'setTimeout', 'setImmediate'] as const).map((name) => t.mock.method(globalThis, name));
    const { component } = widget([runView({ state: 'running' })]);
    component.render(200);
    component.render(200);
    statusIcon(runView({ state: 'running' }), plainTheme, NOW + 1_000);
    for (const timer of timers) assert.equal(timer.mock.callCount(), 0);
  });

  it('reads the registry and the clock on every render', () => {
    const { component, registry, setNow } = widget([runView({ state: 'running' })]);
    assert.match(component.render(200)[0]!, /48s/);
    setNow(NOW + 2_000);
    component.invalidate();
    assert.match(component.render(200)[0]!, /50s/);
    registry.update([runView({ state: 'completed', startedAt: NOW - 48_000, endedAt: NOW + 2_000 })]);
    setNow(NOW + 32_000);
    component.invalidate();
    assert.deepEqual(component.render(200), []);
  });
});

describe('footer agent rows model', () => {
  it('gives the footer the model the child reported for a run started without a model', () => {
    const { rows } = agentRows([runView({ toolCalls: 12, model: undefined, displayModel: 'claude-haiku-4-5' })], { now: NOW });
    assert.equal(rows[0]?.model, 'claude-haiku-4-5');
  });

  it('gives the footer the override while the child has not reported a model', () => {
    const { rows } = agentRows([runView({ toolCalls: 12, model: 'claude-opus-4-1', displayModel: 'claude-opus-4-1' })], { now: NOW });
    assert.equal(rows[0]?.model, 'claude-opus-4-1');
  });

  it('gives no model for a run with neither an override nor a reported model', () => {
    const { rows } = agentRows([runView({ toolCalls: 12, model: undefined, displayModel: undefined })], { now: NOW });
    assert.equal(rows[0]?.model, undefined);
  });
});

describe('agents widget with a context count wider than its column', () => {
  it('keeps every row within the width, in TUI and RPC mode', () => {
    const run = runView({ state: 'running', contextTokens: 1, contextWindow: 10 ** 15 });
    for (const width of [60, 69]) {
      const widget = createAgentsWidget({ registry: fakeRegistry([run]), now: () => NOW, theme: plainTheme });
      for (const line of widget.render(width)) assert.ok(stripVTControlCharacters(line).length <= width, `${width}: ${line}`);
      for (const line of plainLines([run], { width })) assert.ok(line.length <= width, `${width}: ${line}`);
    }
  });
});

describe('widget model column budget', () => {
  // A child reports its model, so a label can take up to 256 cells.
  const LONG_MODEL = 'm'.repeat(256);
  const runs = [
    runView({ agentId: 'a1', model: LONG_MODEL, toolCalls: 2, contextTokens: 23_500, contextWindow: 100_000 }),
    runView({ agentId: 'a2', description: 'Short one', toolCalls: 3 }),
  ];

  it('keeps the status, context and elapsed time of every row at 80 columns beside a 256-cell model', () => {
    const out = plainLines(runs, { width: 80 });
    assert.equal(out.length, 2);
    for (const line of out) assert.ok(line.length <= 80, JSON.stringify(line));
    assert.ok(out[0]!.endsWith(`  2 tools  ${' 24k/100k '.padStart(CONTEXT_WIDTH)}     48s`), JSON.stringify(out[0]));
    assert.ok(out[1]!.endsWith(`  3 tools  ${NO_CONTEXT}     48s`), JSON.stringify(out[1]));
    assert.match(out[0]!, /m…/);
  });

  it('keeps the lingering note of an ended run beside a 256-cell model', () => {
    const lingering = runView({ agentId: 'a3', state: 'failed', startedAt: NOW - 10_000, endedAt: NOW - 1_000, lingeringPids: [7] });
    const out = plainLines([runs[0]!, lingering], { width: 120 });
    for (const line of out) assert.ok(line.length <= 120, JSON.stringify(line));
    assert.ok(out[1]!.endsWith('      9s  process 7 may still be alive, holding its slot'), JSON.stringify(out[1]));
  });
});
