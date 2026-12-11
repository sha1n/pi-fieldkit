import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layoutFooter, type FooterInput, type Span } from '../extensions/footer/layout.ts';
import type { AgentRow } from '../lib/agent-rows.ts';

const CTX_WIDTH = 11;
const ELAPSED_WIDTH = 6;
const GAP = '  ';
// The context readings of `input()` and `EXPLORE` as chips: one cell of padding on each side, inside the chip.
const MAIN_CHIP = ' 142k/1.0M ';
const RUN_CHIP = ' 38k/200k ';

const EXPLORE: AgentRow = {
  mark: '●',
  type: 'explore',
  description: 'Find footer layout tests',
  status: '12 tools',
  contextTokens: 38_000,
  contextWindow: 200_000,
  model: 'claude-haiku-4-5',
  elapsed: '42s',
};
const QUEUED: AgentRow = { mark: '○', type: 'general-purpose', description: 'Update CHANGELOG', status: 'queued' };

function input(overrides: Partial<FooterInput> = {}): FooterInput {
  return {
    folder: 'repo',
    branch: 'main',
    session: 'my-session',
    where: ['● PR #9'],
    usage: [],
    others: [],
    contextTokens: 142_000,
    contextPercent: 14.2,
    contextWindow: 1_000_000,
    stats: '↑1.2M ↓84k',
    cost: '(sub)',
    model: 'claude-opus-4-1',
    thinking: 'high',
    ...overrides,
  };
}

const withRuns = (rows: AgentRow[], overrides: Partial<FooterInput> = {}, hidden = 0, hint = 'alt+a agents') =>
  input({ agents: { rows, hidden, hint }, ...overrides });

const text = (line: Span[]) => line.map((s) => s.text).join('');
const lines = (i: FooterInput, width: number) => layoutFooter(i, width).map(text);
const cells = (s: string) => [...s].length;

/** A row with its left cells, then filler, then the right-anchored context and (with run rows) elapsed columns. */
function row(left: string[], context: string, width: number, elapsed?: string, contextWidth = CTX_WIDTH): string {
  const right = context.padStart(contextWidth) + (elapsed === undefined ? '' : GAP + elapsed.padStart(ELAPSED_WIDTH));
  const head = ` ${left.join(GAP)}`;
  return head + ' '.repeat(width - cells(head) - cells(right)) + right;
}

const cut = (s: string, n: number) => (cells(s) <= n ? s : `${[...s].slice(0, n - 1).join('')}…`);
const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - cells(s)));

// Name column: `└─○ general-purpose` is the widest cell (19); model column: `opus-4-1 • high` (15).
const NAME = 19;
const MODEL = 15;
const DESCRIPTION = cells(EXPLORE.description);
const STATUS = cells(EXPLORE.status);

describe('layoutFooter main row without run rows', () => {
  it('shows the main row under the location line with the context count right-anchored', () => {
    assert.deepEqual(lines(input(), 100), [lines(input(), 100)[0], row(['opus-4-1 • high', '↑1.2M ↓84k  (sub)'], MAIN_CHIP, 100)]);
  });

  it('ends at the context column, with no elapsed column', () => {
    assert.ok(lines(input(), 100)[1].endsWith(`  ${MAIN_CHIP}`));
  });

  it('shows the provider before the model when given', () => {
    assert.equal(
      lines(input({ provider: 'anthropic' }), 100)[1],
      row(['(anthropic) opus-4-1 • high', '↑1.2M ↓84k  (sub)'], MAIN_CHIP, 100),
    );
  });

  it('places usage statuses after the cost in the stats cell', () => {
    assert.equal(lines(input({ usage: ['⚡ fast'] }), 100)[1], row(['opus-4-1 • high', '↑1.2M ↓84k  (sub)  ⚡ fast'], MAIN_CHIP, 100));
  });

  it('shows a model without thinking when the model does not reason', () => {
    assert.equal(lines(input({ thinking: undefined }), 100)[1], row(['opus-4-1', '↑1.2M ↓84k  (sub)'], MAIN_CHIP, 100));
  });

  it('shows no bar and no CTX label', () => {
    const all = lines(input(), 100).join('\n');
    assert.doesNotMatch(all, /CTX|█|░/);
  });

  it('draws the reading as one padded chip span in the band role of the context percent', () => {
    for (const [percent, role] of [
      [0, 'ctxSuccess'],
      [14.2, 'ctxSuccess'],
      [19.9, 'ctxSuccess'],
      [20, 'ctxWarning'],
      [49.9, 'ctxWarning'],
      [50, 'ctxError'],
      [100, 'ctxError'],
    ] as const) {
      const line2 = layoutFooter(input({ contextPercent: percent }), 100)[1];
      assert.deepEqual(
        line2.filter((s) => s.text.includes('142k') || s.text.includes('/1.0M')).map((s) => [s.text, s.role]),
        [[MAIN_CHIP, role]],
        `${percent}%`,
      );
    }
  });

  it('counts the chip padding in the line width', () => {
    for (const width of [100, 60, 40]) {
      const line2 = text(layoutFooter(input(), width)[1]);
      assert.equal(cells(line2), width, JSON.stringify(line2));
      assert.ok(line2.endsWith(MAIN_CHIP), JSON.stringify(line2));
    }
  });

  it('shows an unknown context use as a dim ?/<window>', () => {
    const line2 = layoutFooter(input({ contextTokens: null, contextPercent: null }), 100)[1];
    assert.ok(text(line2).endsWith('  ?/1.0M'), text(line2));
    const ctx = line2.filter((s) => s.text === '?' || s.text === '/1.0M' || s.text === '?/1.0M');
    assert.ok(ctx.length > 0, JSON.stringify(line2));
    for (const s of ctx) assert.equal(s.role, 'dim');
    assert.equal(line2.filter((s) => s.role.startsWith('ctx')).length, 0);
  });

  it('draws the main mark and name in the accent role', () => {
    const line2 = layoutFooter(withRuns([EXPLORE]), 100)[1];
    const name = line2.filter((s) => s.text.includes('◆') || s.text.includes('main'));
    assert.ok(name.length > 0);
    for (const s of name) assert.equal(s.role, 'accent', JSON.stringify(s));
  });

  it('shows no agents hint without run rows', () => {
    assert.doesNotMatch(lines(withRuns([]), 120)[0], /alt\+a agents/);
    assert.equal(lines(withRuns([]), 120).length, 2);
  });
});

describe('layoutFooter main row on a narrow terminal', () => {
  const stats = '↑1.2M ↓84k R12M W610k';
  const full = cells(` (anthropic) opus-4-1 • high  ${stats}  (sub)  `) + CTX_WIDTH;

  it('drops the provider first', () => {
    assert.equal(
      lines(input({ provider: 'anthropic', stats }), full)[1],
      row(['(anthropic) opus-4-1 • high', `${stats}  (sub)`], MAIN_CHIP, full),
    );
    assert.equal(
      lines(input({ provider: 'anthropic', stats }), full - 1)[1],
      row(['opus-4-1 • high', `${stats}  (sub)`], MAIN_CHIP, full - 1),
    );
  });

  it('then cuts the stats cell with an ellipsis, keeping model and context', () => {
    const w = cells(` opus-4-1 • high  ${stats}  (sub)  `) + CTX_WIDTH - 5;
    const room = w - cells(' opus-4-1 • high  ') - GAP.length - CTX_WIDTH;
    assert.equal(
      lines(input({ provider: 'anthropic', stats }), w)[1],
      row(['opus-4-1 • high', cut(`${stats}  (sub)`, room)], MAIN_CHIP, w),
    );
  });
});

describe('layoutFooter run rows', () => {
  const W = 120;

  it('draws the runs as a tree under the main row, in one column grid', () => {
    const out = lines(withRuns([EXPLORE, QUEUED]), W);
    assert.equal(out.length, 4);
    assert.equal(out[1], row([pad('◆ main', NAME), pad('opus-4-1 • high', MODEL), '↑1.2M ↓84k  (sub)'], MAIN_CHIP, W, ''));
    assert.equal(
      out[2],
      row(
        [pad('├─● explore', NAME), pad('haiku-4-5', MODEL), pad(EXPLORE.description, DESCRIPTION), pad('12 tools', STATUS)],
        RUN_CHIP,
        W,
        '42s',
      ),
    );
    assert.equal(
      out[3],
      row([pad('└─○ general-purpose', NAME), pad('–', MODEL), pad(QUEUED.description, DESCRIPTION), pad('queued', STATUS)], '–', W, ''),
    );
  });

  it('right-anchors the context and elapsed columns so they line up on every row', () => {
    const out = lines(withRuns([EXPLORE, { ...EXPLORE, contextTokens: 121_000, elapsed: '3m12s' }, QUEUED]), W);
    const ends = [
      out[1].indexOf(MAIN_CHIP) + cells(MAIN_CHIP),
      out[2].indexOf(RUN_CHIP) + cells(RUN_CHIP),
      out[3].indexOf(' 121k/200k ') + cells(' 121k/200k '),
    ];
    assert.deepEqual(ends, [W - GAP.length - ELAPSED_WIDTH, W - GAP.length - ELAPSED_WIDTH, W - GAP.length - ELAPSED_WIDTH]);
    for (const line of out.slice(1)) assert.equal(cells(line), W, line);
  });

  it('uses ├─ on every run row but the last, which uses └─', () => {
    const out = lines(withRuns([EXPLORE, EXPLORE, QUEUED]), W);
    assert.ok(out[2].startsWith(' ├─● explore'), out[2]);
    assert.ok(out[3].startsWith(' ├─● explore'), out[3]);
    assert.ok(out[4].startsWith(' └─○ general-purpose'), out[4]);
  });

  it('follows the run rows with a dim +n more line, the last shown run then using ├─', () => {
    const lines2 = layoutFooter(withRuns([EXPLORE, QUEUED], {}, 3), W);
    const out = lines2.map(text);
    assert.equal(out.length, 5);
    assert.ok(out[3].startsWith(' ├─○ general-purpose'), out[3]);
    assert.equal(out[4].trimEnd(), ' └ +3 more');
    for (const s of lines2[4].filter((s) => s.text.trim())) assert.equal(s.role, 'dim');
  });

  it('shows the model without a leading claude-, and other models whole', () => {
    const out = lines(withRuns([EXPLORE, { ...EXPLORE, model: 'gpt-5-mini' }]), W);
    assert.match(out[2], /├─● explore {2,}haiku-4-5 {2,}Find/);
    assert.match(out[3], /└─● explore {2,}gpt-5-mini {2,}Find/);
    assert.doesNotMatch(out.join('\n'), /claude-/);
  });

  it('shows a dim – for a run without a model or a context count', () => {
    const spans = layoutFooter(withRuns([QUEUED]), W)[2];
    const dashes = spans.filter((s) => s.text.trim() === '–');
    assert.equal(dashes.length, 2, JSON.stringify(spans));
    for (const s of dashes) assert.equal(s.role, 'dim');
  });

  it('shows a context count without a window as the muted count', () => {
    const spans = layoutFooter(withRuns([{ ...EXPLORE, contextWindow: undefined }]), W)[2];
    assert.ok(text(spans).endsWith(`${'38k'.padStart(CTX_WIDTH)}${GAP}${'42s'.padStart(ELAPSED_WIDTH)}`), text(spans));
    assert.deepEqual(
      spans.filter((s) => s.text.trim() === '38k').map((s) => s.role),
      ['muted'],
    );
  });

  it('draws each run context as one padded chip span in the band role of its own percent', () => {
    const rows = layoutFooter(withRuns([EXPLORE, { ...EXPLORE, contextTokens: 60_000 }, { ...EXPLORE, contextTokens: 121_000 }]), W);
    const chip = (i: number, count: string) =>
      rows[i].filter((s) => s.text.includes(count) || s.text.includes('/200k')).map((s) => [s.text, s.role]);
    assert.deepEqual(chip(2, '38k'), [[RUN_CHIP, 'ctxSuccess']]);
    assert.deepEqual(chip(3, '60k'), [[' 60k/200k ', 'ctxWarning']]);
    assert.deepEqual(chip(4, '121k'), [[' 121k/200k ', 'ctxError']]);
  });

  it('styles guides dim, the run type accent, and description, status and elapsed muted', () => {
    const spans = layoutFooter(withRuns([EXPLORE]), W)[2];
    const role = (t: string) => spans.find((s) => s.text.trim() === t)?.role;
    assert.equal(role('└─'), 'dim');
    assert.equal(role('explore'), 'accent');
    assert.equal(role(EXPLORE.description), 'muted');
    assert.equal(role('12 tools'), 'muted');
    assert.equal(role('42s'), 'muted');
  });

  it('keeps a pre-styled mark raw and measures it with the given measure', () => {
    const mark = '\x1b[32m●\x1b[39m';
    const measure = (s: string) => cells(s.replace(/\x1b\[[0-9;]*m/g, ''));
    const out = layoutFooter(withRuns([{ ...EXPLORE, mark }]), W, measure);
    assert.deepEqual(
      out[2].filter((s) => s.role === 'raw').map((s) => s.text),
      [mark],
    );
    assert.equal(measure(text(out[2])), W);
  });

  it('strips control characters from run strings', () => {
    const dirty: AgentRow = {
      ...EXPLORE,
      type: 'exp\x1b[2Jlore',
      description: 'Find\x07 tests\nnow',
      status: '12\x9b tools',
      model: 'claude-\x9dhaiku',
      elapsed: '4\x002s',
    };
    for (const s of layoutFooter(withRuns([dirty]), W).flat()) {
      if (s.role !== 'raw') assert.doesNotMatch(s.text, /[\u0000-\u001f\u007f-\u009f]/, JSON.stringify(s.text));
    }
  });
});

describe('layoutFooter main row name', () => {
  it('names the main row only while run rows are shown under it', () => {
    for (const width of [40, 100, 160]) {
      assert.doesNotMatch(lines(input(), width)[1], /◆|main/, `width ${width}`);
      assert.match(lines(withRuns([EXPLORE]), width)[1], /^ ◆ main /, `width ${width}`);
    }
  });

  it('starts the unnamed main row with the model, one cell in', () => {
    assert.match(lines(input(), 100)[1], /^ opus-4-1 • high {2}/);
    assert.match(lines(input({ agents: { rows: [], hidden: 0, hint: 'ctrl+alt+down agents' } }), 100)[1], /^ opus-4-1 • high {2}/);
  });
});

describe('layoutFooter unnamed main row thinking text', () => {
  for (const thinking of ['minimal', 'high', 'medium']) {
    it(`never brings the ${thinking} thinking text back at a narrower width than one that dropped or shortened it`, () => {
      const rank = (line: string) => (line.includes(`• ${thinking}`) ? 2 : line.includes('•') ? 1 : 0);
      let previous = 0;
      for (let width = 12; width <= 80; width++) {
        const line = lines(input({ thinking }), width)[1]!;
        assert.ok(rank(line) >= previous, `width ${width}: ${JSON.stringify(line)}`);
        previous = rank(line);
      }
      assert.equal(previous, 2);
    });
  }

  it('keeps the thinking text at the narrowest width the model, thinking and context fit', () => {
    const fit = cells(` opus-4-1 • high${GAP}${MAIN_CHIP}`);
    assert.match(lines(input(), fit)[1]!, /^ opus-4-1 • high {2}/);
  });
});

describe('layoutFooter agents hint', () => {
  it('shows the hint at the right end of line 1 while run rows are shown', () => {
    const line1 = layoutFooter(withRuns([EXPLORE]), 120)[0];
    assert.ok(text(line1).endsWith('● PR #9  alt+a agents'), text(line1));
    assert.equal(cells(text(line1)), 120);
    assert.deepEqual(
      line1.filter((s) => s.text === 'alt+a agents').map((s) => s.role),
      ['dim'],
    );
  });

  it('shows the hint on line 1 only', () => {
    const out = lines(withRuns([EXPLORE, QUEUED], {}, 2), 120);
    assert.equal(out.filter((l) => l.includes('alt+a agents')).length, 1);
  });

  it('shows no hint when the source gives none', () => {
    const out = lines(input({ agents: { rows: [EXPLORE], hidden: 0 } }), 120);
    assert.doesNotMatch(out.join('\n'), /agents\s*$/m);
  });
});

describe('layoutFooter others overflow with run rows', () => {
  it('puts other statuses that do not fit line 1 on a final line after the tree', () => {
    const w = 60;
    const out = lines(withRuns([EXPLORE], { others: ['orca: 2 agents waiting for review'] }, 1), w);
    assert.equal(out.length, 5);
    assert.ok(out[3].trimEnd().endsWith('+1 more'), out[3]);
    assert.equal(out[4], 'orca: 2 agents waiting for review');
  });
});

describe('layoutFooter run rows on a narrow terminal', () => {
  const plain = { stats: '', cost: '', provider: 'anthropic' };
  const rows = [EXPLORE, QUEUED];
  // ` name  model  description  status  context  elapsed`
  const full = 1 + NAME + 2 + MODEL + 2 + DESCRIPTION + 2 + STATUS + 2 + CTX_WIDTH + 2 + ELAPSED_WIDTH;
  // The widest context value of these rows, the main chip; the column narrows to it before the description shrinks.
  const CTX_VALUE = cells(MAIN_CHIP);
  const slack = CTX_WIDTH - CTX_VALUE;
  /** `elapsed: null` draws the row without the elapsed column. */
  const explore = (w: number, description: number, status = true, elapsed: string | null = '42s', context = CTX_VALUE) =>
    row(
      [
        pad('├─● explore', NAME),
        pad('haiku-4-5', MODEL),
        pad(cut(EXPLORE.description, description), description),
        ...(status ? [pad('12 tools', STATUS)] : []),
      ],
      RUN_CHIP,
      w,
      elapsed ?? undefined,
      context,
    );

  it('drops the provider on the main row first', () => {
    const withProvider = full + cells('(anthropic) ');
    assert.match(lines(withRuns(rows, plain), withProvider)[1], /◆ main {2,}\(anthropic\) opus-4-1 • high/);
    const out = lines(withRuns(rows, plain), withProvider - 1);
    assert.doesNotMatch(out[1], /anthropic/);
    assert.equal(out[2], explore(withProvider - 1, DESCRIPTION, true, '42s', CTX_WIDTH));
  });

  it('then narrows the context column to its widest value, keeping the description whole', () => {
    const out = lines(withRuns(rows, plain), full - slack);
    assert.equal(out[2], explore(full - slack, DESCRIPTION));
    assert.ok(out[1].endsWith(`${MAIN_CHIP}${' '.repeat(2 + ELAPSED_WIDTH)}`), out[1]);
  });

  it('then shrinks the description column, cutting with an ellipsis', () => {
    assert.equal(lines(withRuns(rows, plain), full - slack - 4)[2], explore(full - slack - 4, DESCRIPTION - 4));
  });

  it('shrinks the description no further than 10 cells before dropping the status column', () => {
    const atMin = full - slack - (DESCRIPTION - 10);
    assert.equal(lines(withRuns(rows, plain), atMin)[2], explore(atMin, 10));
    const out = lines(withRuns(rows, plain), atMin - 1);
    assert.doesNotMatch(out.join('\n'), /12 tools|queued/);
    // Without the status column the description takes its room back.
    assert.equal(out[2], explore(atMin - 1, Math.min(DESCRIPTION, 10 + STATUS + 2 - 1), false));
  });

  it('then drops the elapsed column', () => {
    const noStatus = 1 + NAME + 2 + MODEL + 2 + 10 + 2 + CTX_VALUE + 2 + ELAPSED_WIDTH;
    const out = lines(withRuns(rows, plain), noStatus - 1);
    assert.doesNotMatch(out.join('\n'), /42s/);
    assert.equal(out[2], explore(noStatus - 1, Math.min(DESCRIPTION, 10 + ELAPSED_WIDTH + 2 - 1), false, null));
    assert.ok(out[1].endsWith(MAIN_CHIP), out[1]);
  });

  it('never drops the model or context columns, and keeps every row within the width', () => {
    for (const w of [61, 55, 50]) {
      const out = lines(withRuns(rows, plain), w);
      for (const line of out) assert.ok(cells(line) <= w, `${w}: ${line}`);
      assert.match(out[1], /opus-4-1/);
      assert.match(out[1], / 142k\/1\.0M $/);
      assert.match(out[2], /haiku-4-5/);
      assert.match(out[2], / 38k\/200k $/);
      assert.match(out[3], /–$/);
    }
  });
});

describe('layoutFooter model ids on a narrow terminal', () => {
  const GENERAL: AgentRow = { ...EXPLORE, type: 'general-purpose', model: 'claude-haiku-4-5' };
  const tree = (width: number) => lines(withRuns([GENERAL]), width).slice(1);

  for (const width of [42, 34]) {
    it(`keeps both model ids whole at ${width} columns, giving up name padding and thinking first`, () => {
      const [main, run] = tree(width);
      for (const line of [main, run]) assert.ok(cells(line!) <= width, `${width}: ${line}`);
      assert.match(main!, /opus-4-1(?!…)/, main);
      assert.match(main!, / 142k\/1\.0M $/, main);
      assert.match(run!, /haiku-4-5/, run);
      assert.match(run!, / 38k\/200k $/, run);
      assert.match(run!, /^ └─●/, run);
    });
  }

  it('keeps both model ids and context counts whole at 24 columns, with no separator for the empty name column', () => {
    const [main, run] = tree(24);
    for (const line of [main, run]) assert.ok(cells(line!) <= 24, line);
    assert.match(main!, /^ opus-4-1 /, main);
    assert.match(main!, / 142k\/1\.0M $/, main);
    assert.match(run!, /^ haiku-4-5 /, run);
    assert.match(run!, / 38k\/200k $/, run);
  });

  it('narrows the context column to its widest value before cutting a model id or count', () => {
    // The model column (9) and the widest context chip (11) with one gap fill 23 columns exactly.
    const [main, run] = tree(23);
    assert.equal(main, ` opus-4-1   ${MAIN_CHIP}`);
    assert.equal(run, ` haiku-4-5  ${RUN_CHIP.padStart(cells(MAIN_CHIP))}`);
  });

  it('cuts every tree line to the width below the room the model and context need', () => {
    for (const width of [20, 12]) {
      for (const line of tree(width)) assert.ok(cells(line) <= width, `${width}: ${line}`);
    }
  });
});

describe('layoutFooter description room', () => {
  const run = (description: string, contextTokens: number): AgentRow => ({
    ...EXPLORE,
    description,
    status: 'done',
    contextTokens,
    contextWindow: 1_000_000,
    model: 'opus-5-5',
  });
  const rows = [
    { ...run('Find contextBand tests (bg)', 40_000), status: '13 tools' },
    run('Summarize footer files (bg)', 20_000),
    run('Summarize CHANGELOG 0.4.0 (bg)', 18_000),
  ];
  const session = {
    provider: 'anthropic',
    model: 'opus-5-5',
    thinking: 'medium',
    stats: '↑38 ↓2.9k R103k W51k CH95.1%',
    contextTokens: 14_000,
    contextPercent: 1.4,
  };

  it('uses the context column padding before cutting a description', () => {
    const out = lines(withRuns(rows, session), 93);
    for (const line of out) assert.ok(cells(line) <= 93, line);
    for (const { description } of rows)
      assert.ok(
        out.some((line) => line.includes(description)),
        description,
      );
    const ends = out.slice(1).map((line) => line.indexOf('/1.0M'));
    assert.equal(new Set(ends).size, 1, out.join('\n'));
  });
});

describe('layoutFooter run context column bound', () => {
  // A child reports its context, so a count can be any finite number; `count` renders 1e308 as `1e+302M`.
  const huge: AgentRow = { ...EXPLORE, contextTokens: 1e308, contextWindow: 1e308 };
  const normal: AgentRow = { ...EXPLORE, elapsed: '1m 5s' };

  it('cuts a context value wider than the column with an ellipsis, keeping the columns aligned on every row', () => {
    const w = 100;
    const out = lines(withRuns([huge, normal]), w);
    for (const line of out) assert.ok(cells(line) <= w, line);
    const runRows = out.slice(2, 4);
    const right = CTX_WIDTH + GAP.length + ELAPSED_WIDTH;
    for (const line of runRows) {
      assert.equal(line.slice(-right - GAP.length, -right), GAP, line);
      assert.equal(cells(line.slice(-right, -ELAPSED_WIDTH - GAP.length)), CTX_WIDTH, line);
    }
    assert.ok(runRows[0].slice(-right, -ELAPSED_WIDTH - GAP.length).endsWith('…'), runRows[0]);
    assert.ok(runRows[0].endsWith('42s'), runRows[0]);
    assert.ok(runRows[1].endsWith('1m 5s'), runRows[1]);
    assert.deepEqual(
      runRows.map((line) => cells(line)),
      [w, w],
    );
  });
});

describe('layoutFooter oversized context chip', () => {
  it('keeps the cut reading and its ellipsis in one chip span in the band role', () => {
    const huge = { contextTokens: 1e308, contextWindow: 1e308 };
    const out = layoutFooter(withRuns([{ ...EXPLORE, ...huge }], { ...huge, contextPercent: 100 }), 100);
    for (const line of out.slice(1, 3)) {
      const chip = line.filter((s) => s.role.startsWith('ctx'));
      assert.equal(chip.length, 1, JSON.stringify(chip));
      assert.equal(chip[0]!.role, 'ctxError');
      assert.match(chip[0]!.text, /^ 1e\+302M\/.*…$/, JSON.stringify(chip[0]));
      assert.equal(cells(chip[0]!.text), CTX_WIDTH, JSON.stringify(chip[0]));
    }
  });
});

describe('layoutFooter where statuses beside the agents hint on a narrow terminal', () => {
  for (const w of [12, 16, 20, 24, 30]) {
    it(`keeps the PR label as whole at ${w} columns with run rows as without them`, () => {
      const without = lines(input(), w)[0];
      const withHint = lines(withRuns([EXPLORE]), w)[0];
      assert.ok(cells(withHint) <= w, JSON.stringify(withHint));
      assert.equal(withHint.includes('● PR #9'), without.includes('● PR #9'), `${JSON.stringify(without)} vs ${JSON.stringify(withHint)}`);
    });
  }
});

describe('layoutFooter model column budget', () => {
  // A child reports its model, so a run's model id can take up to 256 cells.
  const LONG = 'vendor/experimental-reasoning-model-2026-12-04-preview-long-context-edition';
  const CUT = `${[...LONG].slice(0, 23).join('')}…`;
  const rows = [
    { ...EXPLORE, model: LONG, description: 'Summarize footer files' },
    { ...EXPLORE, model: 'claude-haiku-4-5', description: 'Find footer layout tests' },
  ];

  it('cuts a run model longer than 24 cells with an ellipsis, keeping the other cells of every row', () => {
    const out = lines(withRuns(rows), 120);
    for (const line of out) assert.ok(cells(line) <= 120, line);
    assert.ok(out[2]!.includes(`${CUT}  `), out[2]);
    assert.ok(!out[2]!.includes(LONG), out[2]);
    for (const [i, row] of rows.entries()) {
      assert.ok(out[i + 2]!.includes(row.description), out[i + 2]);
      assert.ok(out[i + 2]!.includes('12 tools'), out[i + 2]);
      assert.ok(out[i + 2]!.endsWith('42s'), out[i + 2]);
    }
    assert.match(out[1]!, /opus-4-1 • high {2,}↑1\.2M ↓84k {2}\(sub\)/);
  });

  it('cuts the main model id to 24 cells and keeps its thinking level', () => {
    const out = lines(input({ model: LONG }), 120);
    assert.ok(out[1]!.includes(`${CUT} • high`), out[1]);
  });

  it('shows a model id of exactly 24 cells whole', () => {
    const exact = 'x'.repeat(24);
    assert.ok(lines(withRuns([{ ...EXPLORE, model: exact }]), 120)[2]!.includes(`${exact}  `));
  });
});

describe('layoutFooter selected run row', () => {
  const W = 140;
  const runLine = (rows: AgentRow[], index: number) => layoutFooter(withRuns(rows), W)[2 + index]!;
  const BRIGHT = [EXPLORE.description, EXPLORE.status, EXPLORE.elapsed];

  for (const [label, rows, index, glyph] of [
    ['a row above the last', [EXPLORE, QUEUED], 0, '├─'],
    ['the last row', [QUEUED, EXPLORE], 1, '└─'],
  ] as const) {
    it(`draws a pointer in place of the tree glyph of ${label}, and its text at full brightness`, () => {
      const plain = runLine([...rows], index);
      const selected = runLine(
        rows.map((row, i) => (i === index ? { ...row, selected: true } : row)),
        index,
      );
      assert.equal(selected.length, plain.length);
      assert.equal(plain.filter((s) => s.text === glyph).length, 1, text(plain));
      for (const [i, span] of plain.entries()) {
        const drawn = selected[i]!;
        if (span.text === glyph) assert.deepEqual(drawn, { text: '❯ ', role: 'accent' });
        else if (BRIGHT.includes(span.text)) assert.deepEqual(drawn, { ...span, role: 'plain' });
        else assert.deepEqual(drawn, span);
      }
    });
  }

  it('keeps every other line as it is without a selection', () => {
    const plain = layoutFooter(withRuns([EXPLORE, QUEUED]), W);
    const selected = layoutFooter(withRuns([{ ...EXPLORE, selected: true }, QUEUED]), W);
    assert.deepEqual([selected[0], selected[1], selected[3]], [plain[0], plain[1], plain[3]]);
    assert.deepEqual(selected.map(text).map(cells), plain.map(text).map(cells));
  });

  for (const selected of [false, 'true', 1]) {
    it(`draws a row whose flag is ${JSON.stringify(selected)} as unselected`, () => {
      const flagged = { ...EXPLORE, selected } as unknown as AgentRow;
      assert.deepEqual(layoutFooter(withRuns([flagged, QUEUED]), W), layoutFooter(withRuns([EXPLORE, QUEUED]), W));
    });
  }
});
