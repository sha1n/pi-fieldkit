import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  initTheme,
  type Theme,
  type ThemeBg,
  ToolExecutionComponent,
  type ToolRendererResolver,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent';
import { type Component, Container, getCapabilities, setCapabilities, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { createCollapseResolver } from '../extensions/collapse-tool-output/render.ts';
import {
  type CollapseStyle,
  DEFAULT_SETTINGS,
  isKeyId,
  readSettings,
  STYLES,
  toggleStyle,
} from '../extensions/collapse-tool-output/settings.ts';
import collapseToolOutput from '../extensions/collapse-tool-output/index.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';

// The rows below are pi's own ToolExecutionComponent and pi-tui components, so expanded rows are checked against plain pi.
// Rows hide inline images (showImages false) so that the image fallback is drawn and the output is deterministic.
initTheme('dark');

const CWD = '/tmp';
const WIDTH = 60;
const ui = { requestRender() {} };
type Definition = ToolRenderers & { name?: string };
type Result = {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError: boolean;
  durationMs?: number;
};
type RenderContext = Parameters<NonNullable<ToolRenderers['renderCall']>>[2];

const text = (value: string): Component => ({ render: () => value.split('\n'), invalidate() {} });
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const tools: Record<string, { def: Definition; args: Record<string, unknown> }> = {
  bash: { def: createBashToolDefinition(CWD) as Definition, args: { command: 'ls -la' } },
  read: { def: createReadToolDefinition(CWD) as Definition, args: { path: 'a.ts' } },
  write: { def: createWriteToolDefinition(CWD) as Definition, args: { path: 'a.ts', content: 'x\n'.repeat(15) } },
  edit: { def: createEditToolDefinition(CWD) as Definition, args: { path: 'missing.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
  bare: { def: { name: 'bare' }, args: { a: 1, b: 'two'.repeat(40) } },
  throwing: {
    def: {
      renderCall: () => {
        throw new Error('call');
      },
      renderResult: () => {
        throw new Error('result');
      },
    },
    args: { q: 'x' },
  },
  selfShell: { def: { renderShell: 'self', renderCall: () => text('SELF CALL'), renderResult: () => text('SELF RESULT') }, args: {} },
};

const result = (body: string, isError = false): Result => ({ content: [{ type: 'text', text: body }], isError, durationMs: 1234 });
const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
type Row = InstanceType<typeof ToolExecutionComponent>;
const scenarios: Record<string, (row: Row) => void> = {
  pending: () => {},
  started: (row) => {
    row.setArgsComplete();
    row.markExecutionStarted();
  },
  done: (row) => row.updateResult(result(long) as never, false),
  empty: (row) => row.updateResult(result('') as never, false),
  error: (row) => row.updateResult(result('boom', true) as never, false),
  controlChars: (row) =>
    row.updateResult(result('bell\x07 back\x08 \x1b[31mred\x1b[0m \x9b31mc1 \x1b]8;;http://x\x07link\x1b]8;;\x07 cr\r') as never, false),
  image: (row) =>
    row.updateResult(
      {
        content: [
          { type: 'text', text: 'pic' },
          { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
        ],
        isError: false,
      } as never,
      false,
    ),
  expanded: (row) => {
    row.updateResult(result(long) as never, false);
    row.setExpanded(true);
  },
  expandThenCollapse: (row) => {
    row.updateResult(result(long) as never, false);
    row.setExpanded(true);
    row.setExpanded(false);
  },
};

const rows: Row[] = [];
function mount(name: string, def: ToolRenderers | undefined, args: unknown = tools[name]?.args ?? {}, outputPad?: number): Row {
  const options = outputPad === undefined ? { showImages: false } : { showImages: false, outputPad };
  const row = new ToolExecutionComponent(name, `id-${rows.length}`, args, options, def as never, ui as never, CWD);
  rows.push(row);
  return row;
}
/** Stops the 1-second timers pi's bash renderer starts for partial results, so the test process can exit. */
function stopTimers(): void {
  for (const row of rows.splice(0))
    clearInterval((row as unknown as { rendererState: { interval?: NodeJS.Timeout } }).rendererState.interval);
}
const intervalOf = (row: Row) => (row as unknown as { rendererState: { interval?: NodeJS.Timeout } }).rendererState.interval;

const visible = (lines: readonly string[]) =>
  lines.map((line) => line.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*m/g, '').trimEnd());
/** The call line a collapsed `minimal` row draws for each fixture tool, without the row padding, at WIDTH. */
const CALL: Record<string, string> = {
  bash: 'bash: ls -la',
  read: 'read: a.ts',
  write: 'write: a.ts',
  edit: 'edit: missing.ts',
  bare: visible([truncateToWidth(`bare: ${'two'.repeat(40)}`, WIDTH - 2)])[0]!,
  throwing: 'throwing: x',
  selfShell: 'selfShell',
};

function collapse(style: () => CollapseStyle, active = true) {
  return createCollapseResolver({ style, active: () => active });
}

/** The theme and render context pi hands renderers, captured from a plain pi row. */
const probe = (() => {
  let captured: { theme: Theme; ctx: RenderContext } | undefined;
  const def: ToolRenderers = {
    renderCall: (_args, theme, ctx) => {
      captured = { theme, ctx };
      return text('probe');
    },
  };
  new ToolExecutionComponent('probe', 'probe', {}, { showImages: false }, def as never, ui as never, CWD).render(WIDTH);
  assert.ok(captured);
  return captured;
})();
const theme = probe.theme;
/** The expand hint as pi's keyHint draws it, without escape sequences. */
const HINT = visible([probe.ctx.keyHint('app.tools.expand', 'to expand')])[0]!;

/** The lines a `minimal` row draws below pi's leading spacer line. */
const minimalLines = (row: Row, width = WIDTH) => {
  const lines = row.render(width);
  assert.equal(lines[0], '', 'pi starts every row with a blank spacer line');
  return lines.slice(1);
};
const assertBackground = (lines: readonly string[], token: ThemeBg, message?: string) => {
  assert.ok(lines.length > 0, message);
  for (const line of lines) assert.ok(line.startsWith(theme.getBgAnsi(token)), `${message ?? ''} ${token}: ${JSON.stringify(line)}`);
};
/** The column of every visible cell of `line` drawn without the `token` background, tracking the background through SGR sequences. */
const cellsOffBackground = (line: string, token: ThemeBg): number[] => {
  const want = theme.getBgAnsi(token);
  const off: number[] = [];
  let bg: string | undefined;
  let column = 0;
  for (const [, sgr, char] of line.matchAll(/\x1b\[([0-9;]*)m|\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)|([\s\S])/gu)) {
    if (sgr !== undefined) {
      const params = sgr === '' ? ['0'] : sgr.split(';');
      for (let i = 0; i < params.length; i++) {
        const code = params[i]!;
        if (code === '38' || code === '48') {
          // Extended colors: 5;n or 2;r;g;b. The sub-parameters are values, not operations.
          const length = params[i + 1] === '5' ? 2 : params[i + 1] === '2' ? 4 : 0;
          if (code === '48') bg = `\x1b[${params.slice(i, i + 1 + length).join(';')}m`;
          i += length;
        } else if (code === '0' || code === '49') bg = undefined;
        else if (/^(?:4[0-7]|10[0-7])$/.test(code)) bg = `\x1b[${code}m`;
      }
    } else if (char !== undefined) {
      if (bg !== want) off.push(column);
      column += visibleWidth(char);
    }
  }
  return off;
};
/** Foreground codes, so a segment's colors can be compared with the theme's. */
const fgCodes = (segment: string) => [...segment.matchAll(/\x1b\[(?:3[0-7]|9[0-7]|38;[0-9;]+)m/g)].map((match) => match[0]);

describe('collapseToolOutput settings', () => {
  it('has exactly the styles minimal and off, in that order', () => {
    assert.deepEqual([...STYLES], ['minimal', 'off']);
  });

  it('defaults to minimal with ctrl+alt+c', () => {
    assert.deepEqual(DEFAULT_SETTINGS, { style: 'minimal', shortcut: 'ctrl+alt+c' });
    assert.deepEqual(readSettings({}), { settings: { style: 'minimal', shortcut: 'ctrl+alt+c' }, problems: [] });
  });

  it('reads the minimal and off styles, without a problem', () => {
    for (const style of ['minimal', 'off'] as const) {
      assert.deepEqual(
        readSettings({ collapseToolOutput: { style } }),
        { settings: { style, shortcut: 'ctrl+alt+c' }, problems: [] },
        style,
      );
    }
  });

  it('reads the legacy styles one-line, summary and result as minimal, without a problem', () => {
    for (const style of ['one-line', 'summary', 'result']) {
      assert.deepEqual(
        readSettings({ collapseToolOutput: { style } }),
        { settings: { style: 'minimal', shortcut: 'ctrl+alt+c' }, problems: [] },
        style,
      );
    }
  });

  it('rejects an invalid style, including the removed style hidden', () => {
    for (const style of ['hidden', 'tiny', 'Off', 'Minimal', 'Summary', 3, null]) {
      assert.deepEqual(
        readSettings({ collapseToolOutput: { style } }),
        {
          settings: { style: 'minimal', shortcut: 'ctrl+alt+c' },
          problems: ['Setting collapseToolOutput.style must be one of minimal, off; using "minimal".'],
        },
        String(style),
      );
    }
  });

  it('reads a style and a shortcut, and null turns the shortcut off', () => {
    assert.deepEqual(readSettings({ collapseToolOutput: { style: 'off', shortcut: 'F6' } }).settings, { style: 'off', shortcut: 'f6' });
    assert.equal(readSettings({ collapseToolOutput: { shortcut: null } }).settings.shortcut, null);
  });

  it('falls back and reports invalid values, unknown keys and a non-object', () => {
    const { settings, problems } = readSettings({ collapseToolOutput: { style: 'tiny', shortcut: 3, extra: 1 } });
    assert.deepEqual(settings, { style: 'minimal', shortcut: 'ctrl+alt+c' });
    assert.equal(problems.length, 3);
    assert.match(problems.join('\n'), /style must be one of minimal, off; using "minimal"/);
    assert.match(problems.join('\n'), /Unknown setting collapseToolOutput\.extra/);
    assert.deepEqual(readSettings({ collapseToolOutput: 'off' }).problems, [
      'Setting collapseToolOutput must be an object; using the defaults.',
    ]);
  });

  it('rejects a shortcut pi cannot bind, keeping the default', () => {
    for (const shortcut of ['ctrl+alt+cc', ' f6', 'ctrl + c', 'ctrl+ctrl+c', 'hyper+c', '']) {
      const { settings, problems } = readSettings({ collapseToolOutput: { shortcut } });
      assert.equal(settings.shortcut, 'ctrl+alt+c', shortcut);
      assert.match(problems[0]!, /shortcut must be a key such as "ctrl\+alt\+c", or null/);
    }
  });

  it('rejects a non-ASCII shortcut that lowercases to an ASCII key id, keeping the default', () => {
    // KELVIN SIGN lowercases to an ASCII k, so a check after lowercasing would accept it.
    for (const shortcut of ['alt+\u212a', 'ALT+\u212A', 'ctrl+alt+\u212a']) {
      assert.equal(isKeyId(shortcut), false, shortcut);
      assert.deepEqual(readSettings({ collapseToolOutput: { shortcut } }), {
        settings: { style: 'minimal', shortcut: 'ctrl+alt+c' },
        problems: ['Setting collapseToolOutput.shortcut must be a key such as "ctrl+alt+c", or null; using "ctrl+alt+c".'],
      });
    }
  });

  it('accepts pi key names', () => {
    for (const key of ['ctrl+alt+c', 'shift++', 'super+pageUp', 'f12', 'alt+`', 'ctrl+shift+alt+super+x']) assert.ok(isKeyId(key), key);
  });

  it('toggles between minimal and off', () => {
    assert.deepEqual([toggleStyle('minimal'), toggleStyle('off')], ['off', 'minimal']);
  });
});

describe('collapse renderer: off matches plain pi', () => {
  for (const [name, { def }] of Object.entries(tools)) {
    it(`${name}: every state renders as pi's own row`, () => {
      const { resolve } = collapse(() => 'off');
      for (const [scenario, step] of Object.entries(scenarios)) {
        const plain = mount(name, def);
        const wrapped = mount(
          name,
          resolve(name, () => def),
        );
        step(plain);
        step(wrapped);
        assert.deepEqual(wrapped.render(WIDTH), plain.render(WIDTH), `${name}/${scenario}`);
      }
      stopTimers();
    });
  }

  it('bash: a running row with partial output renders as pi', () => {
    const { resolve } = collapse(() => 'off');
    const [plain, wrapped] = [
      mount('bash', tools.bash!.def),
      mount(
        'bash',
        resolve('bash', () => tools.bash!.def),
      ),
    ];
    for (const row of [plain, wrapped]) {
      row.setArgsComplete();
      row.markExecutionStarted();
      row.updateResult(result('partial') as never, true);
    }
    assert.deepEqual(wrapped.render(WIDTH), plain.render(WIDTH));
    stopTimers();
  });

  it('renderers that draw nothing leave no frame; pi itself leaves one blank line', () => {
    const empty: ToolRenderers = { renderCall: () => new Container(), renderResult: () => new Container() };
    const { resolve } = collapse(() => 'off');
    const [plain, wrapped] = [
      mount('empty', empty),
      mount(
        'empty',
        resolve('empty', () => empty),
      ),
    ];
    plain.updateResult(result('x') as never, false);
    wrapped.updateResult(result('x') as never, false);
    assert.deepEqual(plain.render(WIDTH), ['']);
    assert.deepEqual(wrapped.render(WIDTH), []);
  });
});

describe('collapse renderer: pass-through and expanded rows', () => {
  for (const [name, { def }] of Object.entries(tools)) {
    it(`${name}: an expanded row renders as pi's own row in every style`, () => {
      for (const style of STYLES) {
        const { resolve } = collapse(() => style);
        const plain = mount(name, def);
        const wrapped = mount(
          name,
          resolve(name, () => def),
        );
        scenarios.expanded!(plain);
        scenarios.expanded!(wrapped);
        assert.deepEqual(wrapped.render(WIDTH), plain.render(WIDTH), `${name}/${style}`);
      }
      stopTimers();
    });
  }

  it('a tool without a definition passes through, so pi keeps its raw view', () => {
    for (const style of STYLES)
      assert.equal(
        collapse(() => style).resolve('mcp_tool', () => undefined),
        undefined,
        style,
      );
  });

  it('passes the renderers through when not active', () => {
    const def = tools.read!.def;
    for (const style of STYLES)
      assert.equal(
        collapse(() => style, false).resolve('read', () => def),
        def,
        style,
      );
  });
});

describe('collapse renderer: minimal', () => {
  const minimalRow = (name: string, outputPad?: number) => {
    const { resolve } = collapse(() => 'minimal');
    return mount(
      name,
      resolve(name, () => tools[name]!.def),
      tools[name]!.args,
      outputPad,
    );
  };
  const finished = (name: string, body = long, isError = false) => {
    const row = minimalRow(name);
    row.setArgsComplete();
    row.markExecutionStarted();
    row.updateResult(result(body, isError) as never, false);
    return row;
  };

  it('a running row is exactly one line, <tool>: <preview>, on the pending background, with no padding lines', () => {
    for (const name of Object.keys(tools)) {
      const pending = minimalRow(name);
      assert.deepEqual(visible(minimalLines(pending)), [` ${CALL[name]}`], `${name}/pending`);
      assertBackground(minimalLines(pending), 'toolPendingBg', `${name}/pending`);
      const started = minimalRow(name);
      scenarios.started!(started);
      assert.deepEqual(visible(minimalLines(started)), [` ${CALL[name]}`], `${name}/started`);
      assertBackground(minimalLines(started), 'toolPendingBg', `${name}/started`);
    }
    stopTimers();
  });

  it('a running row with partial output is still one line on the pending background', () => {
    const row = minimalRow('bash');
    row.setArgsComplete();
    row.markExecutionStarted();
    row.updateResult(result('partial') as never, true);
    assert.deepEqual(visible(minimalLines(row)), [' bash: ls -la']);
    assertBackground(minimalLines(row), 'toolPendingBg');
    stopTimers();
  });

  it('draws the raw tool name in bold, and the name and colon in the toolTitle color', () => {
    const titleColored = (name: string, line: string, end: number) => {
      const start = line.indexOf(name);
      assert.ok(start >= 0 && end > start, `${name}: ${JSON.stringify(line)}`);
      const segment = line.slice(start, end);
      assert.ok(
        line
          .slice(0, end)
          .replace(/\x1b\[(?:3[0-9]|9[0-7]|38;[0-9;]+)m/g, '')
          .includes(theme.bold(name)),
        `${name}: ${JSON.stringify(segment)}`,
      );
      assert.ok(!segment.includes('\x1b[39m') && !segment.includes('\x1b[0m'), `${name}: color reset early: ${JSON.stringify(segment)}`);
      const codes = [...fgCodes(line.slice(0, start)).slice(-1), ...fgCodes(segment)];
      assert.ok(codes.length > 0, `${name}: no foreground color`);
      for (const code of codes) assert.equal(code, theme.getFgAnsi('toolTitle'), `${name}: ${JSON.stringify(segment)}`);
    };
    for (const name of ['bash', 'mcp__server__tool', 'Agent']) {
      const { resolve } = collapse(() => 'minimal');
      const withPreview = mount(
        name,
        resolve(name, () => tools.read!.def),
        tools.read!.args,
      );
      const [line] = minimalLines(withPreview);
      assert.equal(visible([line!])[0], ` ${name}: a.ts`);
      titleColored(name, line!, line!.indexOf(':', line!.indexOf(name)) + 1);
      const alone = mount(
        name,
        resolve(name, () => tools.read!.def),
        {},
      );
      const [nameOnly] = minimalLines(alone);
      assert.equal(visible([nameOnly!])[0], ` ${name}`);
      titleColored(name, nameOnly!, nameOnly!.lastIndexOf(name) + name.length);
    }
  });

  it('pads the lines horizontally by the row outputPad', () => {
    const row = minimalRow('read', 3);
    assert.deepEqual(visible(minimalLines(row)), ['   read: a.ts']);
    row.updateResult(result('a') as never, false);
    assert.deepEqual(visible(minimalLines(row)), ['   read: a.ts', `   ✓ 1 line · 1.2s · ${HINT}`]);
  });

  it('a completed row adds a summary line: status, line count, duration and the expand key, on the success background', () => {
    for (const name of Object.keys(tools)) {
      const lines = minimalLines(finished(name));
      assert.deepEqual(visible(lines), [` ${CALL[name]}`, ` ✓ 30 lines · 1.2s · ${HINT}`], name);
      assertBackground(lines, 'toolSuccessBg', name);
    }
    stopTimers();
  });

  it('a failed row shows ✗ on the error background', () => {
    for (const name of Object.keys(tools)) {
      const lines = minimalLines(finished(name, 'boom', true));
      assert.deepEqual(visible(lines), [` ${CALL[name]}`, ` ✗ 1 line · 1.2s · ${HINT}`], name);
      assertBackground(lines, 'toolErrorBg', name);
    }
    stopTimers();
  });

  it('a call line cut to the width keeps the frame background on the ellipsis and every cell up to the width, in every state', () => {
    const command = `cd /Users/someone/projects/repository && gh pr view --json title,body,state ${'x'.repeat(80)}`;
    const states: [string, ThemeBg, (row: Row) => void][] = [
      ['pending', 'toolPendingBg', () => {}],
      ['success', 'toolSuccessBg', (row) => row.updateResult(result('a\nb') as never, false)],
      ['error', 'toolErrorBg', (row) => row.updateResult(result('boom', true) as never, false)],
    ];
    for (const [state, token, settle] of states) {
      for (const width of [WIDTH, 20]) {
        const { resolve } = collapse(() => 'minimal');
        const row = mount(
          'bash',
          resolve('bash', () => tools.bash!.def),
          { command },
        );
        row.setArgsComplete();
        row.markExecutionStarted();
        settle(row);
        const [call] = minimalLines(row, width);
        assert.ok(visible([call!])[0]!.endsWith('...'), `${state}/${width}: not truncated: ${JSON.stringify(call)}`);
        assert.equal(visibleWidth(call!), width, `${state}/${width}: ${JSON.stringify(call)}`);
        assert.deepEqual(cellsOffBackground(call!, token), [], `${state}/${width} cells off ${token}: ${JSON.stringify(call)}`);
      }
    }
    stopTimers();
  });

  it('colors the mark success or error and the counts and duration muted', () => {
    const ok = minimalLines(finished('read'))[1]!;
    assert.ok(ok.includes(theme.fg('success', '✓')), JSON.stringify(ok));
    assert.ok(ok.includes(`${theme.getFgAnsi('muted')}30 lines · 1.2s ·`), JSON.stringify(ok));
    assert.ok(ok.includes(probe.ctx.keyHint('app.tools.expand', 'to expand')), JSON.stringify(ok));
    const failed = minimalLines(finished('read', 'boom', true))[1]!;
    assert.ok(failed.includes(theme.fg('error', '✗')), JSON.stringify(failed));
    assert.ok(failed.includes(`${theme.getFgAnsi('muted')}1 line · 1.2s ·`), JSON.stringify(failed));
  });

  it('keeps the call line unchanged once the call completes', () => {
    const row = minimalRow('bash');
    const [running] = visible(minimalLines(row));
    row.updateResult(result(long) as never, false);
    assert.equal(visible(minimalLines(row))[0], running);
    stopTimers();
  });

  it('an empty result shows 0 lines', () => {
    assert.deepEqual(visible(minimalLines(finished('read', ''))), [' read: a.ts', ` ✓ 0 lines · 1.2s · ${HINT}`]);
  });

  it('counts text lines as pi shows them, without a trailing newline', () => {
    assert.equal(visible(minimalLines(finished('read', 'a\nb\n')))[1], ` ✓ 2 lines · 1.2s · ${HINT}`);
    assert.equal(visible(minimalLines(finished('read', 'a\x07\x1b[31mb\x1b[0m')))[1], ` ✓ 1 line · 1.2s · ${HINT}`);
  });

  it('shows the duration only when pi reports one', () => {
    const row = minimalRow('read');
    row.updateResult({ content: [{ type: 'text', text: 'a' }], isError: false } as never, false);
    assert.deepEqual(visible(minimalLines(row)), [' read: a.ts', ` ✓ 1 line · ${HINT}`]);
  });

  it('counts images only when the result has some', () => {
    const one = minimalRow('read');
    one.updateResult(
      {
        content: [
          { type: 'text', text: 'pic' },
          { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
        ],
        isError: false,
        durationMs: 1234,
      } as never,
      false,
    );
    assert.deepEqual(visible(minimalLines(one)).slice(0, 2), [' read: a.ts', ` ✓ 1 line · 1 image · 1.2s · ${HINT}`]);
    const two = minimalRow('read');
    const image = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
    two.updateResult({ content: [image, image], isError: false } as never, false);
    assert.deepEqual(visible(minimalLines(two)).slice(0, 2), [' read: a.ts', ` ✓ 0 lines · 2 images · ${HINT}`]);
  });

  it('replaces the collapsed view of a tool that draws its own frame', () => {
    const lines = minimalLines(finished('selfShell'));
    assert.deepEqual(visible(lines), [' selfShell', ` ✓ 30 lines · 1.2s · ${HINT}`]);
    assert.ok(!visible(lines).some((line) => line.includes('SELF')));
    assertBackground(lines, 'toolSuccessBg');
  });

  it('drops previews such as write content from the collapsed row', () => {
    assert.deepEqual(visible(minimalLines(finished('write', ''))), [' write: a.ts', ` ✓ 0 lines · 1.2s · ${HINT}`]);
  });

  it('expanding and collapsing again returns to the collapsed row, in every style', () => {
    for (const style of STYLES) {
      const { resolve } = collapse(() => style);
      const [once, again] = [
        mount(
          'bash',
          resolve('bash', () => tools.bash!.def),
        ),
        mount(
          'bash',
          resolve('bash', () => tools.bash!.def),
        ),
      ];
      once.updateResult(result(long) as never, false);
      again.updateResult(result(long) as never, false);
      again.setExpanded(true);
      assert.ok(visible(again.render(WIDTH)).includes(' line 29'), style);
      again.setExpanded(false);
      assert.deepEqual(again.render(WIDTH), once.render(WIDTH), style);
    }
    stopTimers();
  });

  it('a left click on the row expands it and a second click collapses it, as in pi, in every style', () => {
    const click = (row: Row) => {
      const lines = row.render(WIDTH);
      const y = visible(lines).findIndex((line) => line === ' $ ls -la' || line === ' bash: ls -la');
      assert.ok(y >= 0, JSON.stringify(visible(lines)));
      const handled = row.handleMouse({
        type: 'click',
        button: 'left',
        x: 2,
        y,
        screenX: 2,
        screenY: y,
        width: WIDTH,
        height: lines.length,
        shift: false,
        alt: false,
        ctrl: false,
      } as never);
      assert.ok(handled);
    };
    for (const style of STYLES) {
      const { resolve } = collapse(() => style);
      const [plain, clicked] = [
        mount(
          'bash',
          resolve('bash', () => tools.bash!.def),
        ),
        mount(
          'bash',
          resolve('bash', () => tools.bash!.def),
        ),
      ];
      plain.updateResult(result(long) as never, false);
      clicked.updateResult(result(long) as never, false);
      const collapsed = visible(plain.render(WIDTH));
      // pi's own collapsed bash row (off) previews the last lines, so the first line marks an expanded row.
      assert.ok(!collapsed.includes(' line 0'), style);
      if (style !== 'off') assert.ok(!collapsed.includes(' line 29'), style);
      click(clicked);
      assert.ok(visible(clicked.render(WIDTH)).includes(' line 0'), style);
      assert.ok(visible(clicked.render(WIDTH)).includes(' line 29'), style);
      click(clicked);
      assert.deepEqual(visible(clicked.render(WIDTH)), collapsed, style);
    }
    stopTimers();
  });

  it('refresh redraws rows already on screen in the new style', () => {
    let style: CollapseStyle = 'minimal';
    const { resolve, refresh } = collapse(() => style);
    const row = mount(
      'bash',
      resolve('bash', () => tools.bash!.def),
    );
    row.updateResult(result(long) as never, false);
    const minimal = row.render(WIDTH);
    assert.deepEqual(visible(minimal), ['', ' bash: ls -la', ` ✓ 30 lines · 1.2s · ${HINT}`]);
    const plain = mount('bash', tools.bash!.def);
    plain.updateResult(result(long) as never, false);
    style = 'off';
    assert.deepEqual(row.render(WIDTH), minimal);
    refresh();
    assert.deepEqual(row.render(WIDTH), plain.render(WIDTH));
    style = 'minimal';
    refresh();
    assert.deepEqual(row.render(WIDTH), minimal);
    stopTimers();
  });

  it('drops the handles of collected rows as rows are added, without waiting for a refresh', () => {
    const created: { dead: boolean; derefs: number }[] = [];
    const RealWeakRef = globalThis.WeakRef;
    class FakeWeakRef<T extends object> {
      readonly handle = { dead: false, derefs: 0 };
      private readonly target: T;
      constructor(target: T) {
        this.target = target;
        created.push(this.handle);
      }
      deref(): T | undefined {
        this.handle.derefs++;
        return this.handle.dead ? undefined : this.target;
      }
    }
    globalThis.WeakRef = FakeWeakRef as unknown as WeakRefConstructor;
    try {
      const { resolve, refresh } = collapse(() => 'minimal');
      const add = () =>
        mount(
          'read',
          resolve('read', () => tools.read!.def),
        ).render(WIDTH);
      for (let i = 0; i < 63; i++) add();
      for (const handle of created) handle.dead = true;
      add();
      for (const handle of created) handle.derefs = 0;
      refresh();
      assert.equal(created.filter((handle) => handle.dead && handle.derefs > 0).length, 0);
    } finally {
      globalThis.WeakRef = RealWeakRef;
    }
  });

  it('keeps the underlying renderer running while its output is hidden, so pi stops the bash timer', () => {
    const row = minimalRow('bash');
    row.setArgsComplete();
    row.markExecutionStarted();
    row.updateResult(result('partial') as never, true);
    row.render(WIDTH);
    assert.ok(intervalOf(row), 'the bash renderer starts its timer on a partial result');
    row.updateResult(result('done') as never, false);
    assert.equal(intervalOf(row), undefined);
    stopTimers();
  });

  it('hands the underlying renderer its own last components and a separate state per row', () => {
    const seen: { call: unknown[]; result: unknown[] } = { call: [], result: [] };
    const tracked: ToolRenderers = {
      renderCall: (_args, _theme, ctx) => {
        seen.call.push(ctx.lastComponent);
        return text('CALL');
      },
      renderResult: (_result, _options, _theme, ctx) => {
        seen.result.push(ctx.lastComponent);
        return text('RESULT');
      },
    };
    const { resolve } = collapse(() => 'minimal');
    const renderers = resolve('t', () => tracked);
    const first = mount('t', renderers);
    mount('t', renderers);
    first.updateResult(result('a') as never, false);
    first.setExpanded(true);
    assert.deepEqual(
      seen.call.map((c) => (c === undefined ? 'none' : visible((c as Component).render(10))[0])),
      ['none', 'none', 'CALL', 'CALL'],
    );
    assert.deepEqual(
      seen.result.map((c) => (c === undefined ? 'none' : visible((c as Component).render(10))[0])),
      ['none', 'RESULT'],
    );
  });

  describe('narrow widths truncate the lines instead of wrapping them', () => {
    const LONG_NAME = 'mcp__some_long_server__some_long_tool_name';
    const assertFits = (lines: readonly string[], count: number, width: number, message: string) => {
      assert.equal(lines.length, count, `${message}: ${JSON.stringify(visible(lines))}`);
      for (const line of lines)
        assert.ok(visibleWidth(line) <= width, `${message}: ${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
    };

    for (const width of [20, 24, 30]) {
      it(`a long tool name keeps the running row one line and the completed row two lines at width ${width}`, () => {
        const { resolve } = collapse(() => 'minimal');
        const row = mount(
          LONG_NAME,
          resolve(LONG_NAME, () => tools.read!.def),
          tools.read!.args,
        );
        assertFits(minimalLines(row, width), 1, width, 'running');
        assert.equal(visible(minimalLines(row, width))[0], ` ${visible([truncateToWidth(`${LONG_NAME}: a.ts`, width - 2)])[0]}`, 'running');
        row.updateResult(result('a') as never, false);
        assertFits(minimalLines(row, width), 2, width, 'completed');
        assert.ok(visible(minimalLines(row, width))[1]!.startsWith(' ✓ '), 'completed');
      });

      it(`a long summary keeps the completed row two lines at width ${width}`, () => {
        const { resolve } = collapse(() => 'minimal');
        const row = mount(
          'read',
          resolve('read', () => tools.read!.def),
          tools.read!.args,
        );
        const image = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
        row.updateResult(
          { content: [{ type: 'text', text: long }, image, image], isError: false, durationMs: 987_654_321 } as never,
          false,
        );
        assertFits(minimalLines(row, width), 2, width, 'completed');
        assert.deepEqual(visible(minimalLines(row, width))[0], ' read: a.ts');
        assert.ok(visible(minimalLines(row, width))[1]!.startsWith(' ✓ 30 lines'), 'completed');
      });
    }
  });

  it('a summary line cut to the width keeps the frame background on the ellipsis and every cell up to the width, on success and error', () => {
    const image = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
    const states: [string, ThemeBg, boolean][] = [
      ['success', 'toolSuccessBg', false],
      ['error', 'toolErrorBg', true],
    ];
    for (const [state, token, isError] of states) {
      for (const width of [20, 24, 30]) {
        const { resolve } = collapse(() => 'minimal');
        const row = mount(
          'read',
          resolve('read', () => tools.read!.def),
          tools.read!.args,
        );
        row.updateResult({ content: [{ type: 'text', text: long }, image, image], isError, durationMs: 987_654_321 } as never, false);
        const summary = minimalLines(row, width)[1]!;
        assert.ok(visible([summary])[0]!.endsWith('...'), `${state}/${width}: not truncated: ${JSON.stringify(summary)}`);
        assert.equal(visibleWidth(summary), width, `${state}/${width}: ${JSON.stringify(summary)}`);
        assert.deepEqual(cellsOffBackground(summary, token), [], `${state}/${width} cells off ${token}: ${JSON.stringify(summary)}`);
      }
    }
  });

  describe('status transitions on one row', () => {
    const steps = (row: Row, label: string) => {
      const lines = minimalLines(row);
      return { lines, call: visible(lines)[0], label };
    };

    it('pending, partial result, then success: pending background until the final result, then success', () => {
      const row = minimalRow('bash');
      const pending = steps(row, 'pending');
      assert.equal(pending.lines.length, 1);
      assertBackground(pending.lines, 'toolPendingBg', 'pending');
      row.setArgsComplete();
      row.markExecutionStarted();
      row.updateResult(result('partial') as never, true);
      const partial = steps(row, 'partial');
      assert.equal(partial.lines.length, 1, 'partial');
      assertBackground(partial.lines, 'toolPendingBg', 'partial');
      row.updateResult(result('partial\nmore') as never, true);
      const morePartial = steps(row, 'partial again');
      assert.equal(morePartial.lines.length, 1, 'partial again');
      assertBackground(morePartial.lines, 'toolPendingBg', 'partial again');
      row.updateResult(result(long) as never, false);
      const done = steps(row, 'success');
      assert.equal(done.lines.length, 2, 'success');
      assertBackground(done.lines, 'toolSuccessBg', 'success');
      assert.equal(visible(done.lines)[1], ` ✓ 30 lines · 1.2s · ${HINT}`);
      for (const step of [partial, morePartial, done]) assert.equal(step.call, pending.call, step.label);
      stopTimers();
    });

    it('pending, partial result, then error: error background and ✗ once it fails', () => {
      const row = minimalRow('bash');
      const pending = steps(row, 'pending');
      row.setArgsComplete();
      row.markExecutionStarted();
      row.updateResult(result('partial') as never, true);
      const partial = steps(row, 'partial');
      assertBackground(partial.lines, 'toolPendingBg', 'partial');
      row.updateResult(result('boom', true) as never, false);
      const failed = steps(row, 'error');
      assert.equal(failed.lines.length, 2, 'error');
      assertBackground(failed.lines, 'toolErrorBg', 'error');
      assert.equal(visible(failed.lines)[1], ` ✗ 1 line · 1.2s · ${HINT}`);
      for (const step of [partial, failed]) assert.equal(step.call, pending.call, step.label);
      stopTimers();
    });

    it('pending, then an aborted call (an error result pi synthesizes, without a duration): error background', () => {
      const row = minimalRow('read');
      const pending = steps(row, 'pending');
      assertBackground(pending.lines, 'toolPendingBg', 'pending');
      row.setArgsComplete();
      row.markExecutionStarted();
      row.updateResult({ content: [{ type: 'text', text: 'Operation aborted' }], isError: true } as never, false);
      const aborted = steps(row, 'aborted');
      assert.equal(aborted.lines.length, 2, 'aborted');
      assertBackground(aborted.lines, 'toolErrorBg', 'aborted');
      assert.equal(visible(aborted.lines)[1], ` ✗ 1 line · ${HINT}`);
      assert.equal(aborted.call, pending.call);
    });
  });

  it('with inline images shown, keeps its two lines and the image count, and pi still draws the image below the row', () => {
    const saved = getCapabilities();
    setCapabilities({ ...saved, images: 'kitty' });
    try {
      const content = [
        { type: 'text', text: 'pic' },
        { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
      ];
      const imageResult = { content, isError: false, durationMs: 1234 } as never;
      const { resolve } = collapse(() => 'minimal');
      const def = tools.read!.def;
      const plain = new ToolExecutionComponent('read', 'img-plain', tools.read!.args, { showImages: true }, def as never, ui as never, CWD);
      const row = new ToolExecutionComponent(
        'read',
        'img-minimal',
        tools.read!.args,
        { showImages: true },
        resolve('read', () => def) as never,
        ui as never,
        CWD,
      );
      plain.updateResult(imageResult, false);
      row.updateResult(imageResult, false);
      const lines = minimalLines(row);
      assert.deepEqual(visible(lines.slice(0, 2)), [' read: a.ts', ` ✓ 1 line · 1 image · 1.2s · ${HINT}`]);
      assertBackground(lines.slice(0, 2), 'toolSuccessBg');
      const imageId = (line: string) => line.replace(/\bi=\d+/g, 'i=ID');
      const below = lines.slice(2).map(imageId);
      assert.ok(
        below.some((line) => line.includes('\x1b_G')),
        `pi draws the image below the row: ${JSON.stringify(below)}`,
      );
      assert.deepEqual(
        below,
        plain.render(WIDTH).slice(-below.length).map(imageId),
        'the image lines are those pi draws below its own row',
      );
    } finally {
      setCapabilities(saved);
    }
  });
});

interface Command {
  handler(args: string, ctx: unknown): Promise<void>;
  getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
}
interface Shortcut {
  description?: string;
  handler(ctx: unknown): unknown;
}

// pi's getAgentDir() resolves PI_CODING_AGENT_DIR first; every extension test points it at its own temp dir.
const agentRoot = mkdtempSync(join(tmpdir(), 'collapse-agent-'));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
after(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  rmSync(agentRoot, { recursive: true, force: true });
});
let agentDirs = 0;
const newAgentDir = () => {
  const dir = join(agentRoot, `agent-${agentDirs++}`);
  mkdirSync(dir);
  return dir;
};
const STATE_FILE = 'collapse-tool-output.json';
const storeStyle = (dir: string, content: unknown) =>
  writeFileSync(join(dir, STATE_FILE), typeof content === 'string' ? content : JSON.stringify(content));
const storedStyle = (dir: string): unknown =>
  existsSync(join(dir, STATE_FILE)) ? JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) : undefined;
/** An agent dir the extension cannot write to: its parent is a regular file. */
const unwritableAgentDir = () => {
  const file = join(newAgentDir(), 'file');
  writeFileSync(file, '');
  return join(file, 'agent');
};

/** One extension instance, as pi loads it for a session; instances sharing `agentDir` model sessions on one machine. */
function setup(settings: unknown = {}, { bound = true, agentDir = newAgentDir() } = {}) {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const registrations = captureRegistrations<{ command: Command; shortcut: Shortcut }>();
  const resolvers: ToolRendererResolver[] = [];
  const runtime = { bound };
  const fake = fakePi({
    ...registrations.members,
    registerToolRenderer: (resolver) => void resolvers.push(resolver),
    getSettings: () => {
      if (!runtime.bound) throw new Error('Extension runtime not initialized.');
      return rawSettings(settings);
    },
  });
  collapseToolOutput(fake.pi);
  const log: string[] = [];
  const ctx = (mode: 'tui' | 'rpc' | 'print', picked?: string, hasUI = mode !== 'print') => ({
    mode,
    hasUI,
    ui: {
      setStatus: (key: string, value: string | undefined) => log.push(`status ${key}=${value}`),
      notify: (message: string, level: string) => log.push(`${level} ${message}`),
      select: async (title: string, options: string[]) => {
        log.push(`select ${title}: ${options.join(',')}`);
        return picked;
      },
    },
  });
  const start = (mode: 'tui' | 'rpc' | 'print' = 'tui') => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    return fake.emitPartial('session_start', { reason: 'startup' }, ctx(mode));
  };
  const command = (args: string, context = ctx('tui')) => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    return registrations.commands.get('collapse')!.handler(args, context);
  };
  /** A finished bash row on screen, drawn through the extension's resolver. */
  const row = () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const mounted = mount(
      'bash',
      resolvers[0]!('bash', () => tools.bash!.def),
    );
    mounted.updateResult(result('one') as never, false);
    return mounted;
  };
  return { registrations, resolvers, log, ctx, start, command, row, runtime, agentDir };
}

const MINIMAL_ROW = () => ['', ' bash: ls -la', ` ✓ 1 line · 1.2s · ${HINT}`];
/** The style a finished bash row from `setup().row()` shows. */
function styleOf(row: Row): CollapseStyle | 'other' {
  const plain = mount('bash', tools.bash!.def);
  plain.updateResult(result('one') as never, false);
  const rendered = row.render(WIDTH);
  if (JSON.stringify(rendered) === JSON.stringify(plain.render(WIDTH))) return 'off';
  const lines = visible(rendered);
  if (JSON.stringify(lines) === JSON.stringify(MINIMAL_ROW())) return 'minimal';
  return 'other';
}
/** The `setStatus` calls in a session's log; the extension makes none. */
const statusCalls = (log: readonly string[]) => log.filter((line) => line.startsWith('status '));
const UNKNOWN = (arg: string) => `warning Unknown style "${arg}". Use one of: minimal, off.`;

describe('collapse renderer: minimal argument preview', () => {
  const callRow = (name: string, args: unknown) => {
    const { resolve } = collapse(() => 'minimal');
    return mount(
      name,
      resolve(name, () => ({})),
      args,
    );
  };
  const rawCall = (name: string, args: unknown, width = WIDTH) => minimalLines(callRow(name, args), width)[0]!;
  const call = (name: string, args: unknown, width = WIDTH) => visible([rawCall(name, args, width)])[0];

  it('previews the argument each known tool names, ahead of earlier arguments', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['bash', { description: 'list', command: 'ls -la' }, 'ls -la'],
      ['read', { offset: 'o', path: 'a.ts' }, 'a.ts'],
      ['write', { content: 'body', path: 'a.ts' }, 'a.ts'],
      ['edit', { edits: 'e', path: 'a.ts' }, 'a.ts'],
      ['ls', { other: 'o', path: 'src' }, 'src'],
      ['Agent', { prompt: 'long prompt', description: 'short task' }, 'short task'],
      ['WebSearch', { other: 'o', query: 'what is pi' }, 'what is pi'],
      ['SendMessage', { to: 'agent-1', message: 'continue' }, 'continue'],
      ['TaskStop', { other: 'o', task_id: 'agent-2' }, 'agent-2'],
      ['codemode', { other: 'o', code: 'return 1' }, 'return 1'],
    ];
    for (const [name, args, preview] of cases) assert.equal(call(name, args), ` ${name}: ${preview}`, name);
  });

  it('grep and find preview the pattern, and the path when one is given', () => {
    for (const name of ['grep', 'find']) {
      assert.equal(call(name, { path: 'src', pattern: 'TODO' }), ` ${name}: TODO in src`, name);
      assert.equal(call(name, { pattern: 'TODO' }), ` ${name}: TODO`, `${name} without path`);
      assert.equal(call(name, { pattern: 'TODO', path: '' }), ` ${name}: TODO`, `${name} empty path`);
      assert.equal(call(name, { pattern: 'TODO', path: ' \x07\n ' }), ` ${name}: TODO`, `${name} blank path`);
      assert.equal(call(name, { pattern: 'TODO', path: 7 }), ` ${name}: TODO`, `${name} non-string path`);
    }
  });

  it('an unknown tool previews its first non-empty string argument', () => {
    const args = {
      n: 1,
      flag: true,
      obj: { s: 'nested' },
      list: ['item'],
      blank: '   ',
      control: '\x07\x1b[0m',
      first: 'first',
      second: 'second',
    };
    assert.equal(call('mcp__server__tool', args), ' mcp__server__tool: first');
  });

  it('a known tool without a usable value for its key falls back to the first non-empty string', () => {
    assert.equal(call('bash', { cwd: '/repo' }), ' bash: /repo');
    assert.equal(call('bash', { command: 5, cwd: '/repo' }), ' bash: /repo');
    assert.equal(call('bash', { command: ' \n ', cwd: '/repo' }), ' bash: /repo');
    assert.equal(call('read', { limit: 10, path: ['a.ts'], encoding: 'utf8' }), ' read: utf8');
  });

  it('draws the tool name alone when the arguments are not a plain object', () => {
    class Args {
      command = 'echo instance';
    }
    const cases: [string, unknown][] = [
      ['Date', Object.assign(new Date(0), { command: 'echo date' })],
      ['Map', Object.assign(new Map([['command', 'echo entry']]), { command: 'echo map' })],
      ['class instance', new Args()],
      ['RegExp', Object.assign(/x/, { command: 'echo regexp' })],
    ];
    for (const [label, args] of cases) assert.equal(call('bash', args), ' bash', label);
  });

  it('shows a preferred argument that is non-blank only after a long blank or escape prefix', () => {
    const padded: [string, string][] = [
      ['spaces', `${' '.repeat(1000)}echo chosen`],
      ['newlines', `${'\n'.repeat(1000)}echo chosen`],
      ['SGR sequences', `${'\x1b[0m'.repeat(500)}echo chosen`],
      ['control characters', `${'\x07'.repeat(1000)}echo chosen`],
      ['megabyte of spaces', `${' '.repeat(1_000_000)}echo chosen`],
    ];
    for (const [label, command] of padded) assert.equal(call('bash', { command, cwd: '/repo' }), ' bash: echo chosen', label);
    for (const name of ['grep', 'find'])
      assert.equal(call(name, { pattern: 'TODO', path: `${' '.repeat(1000)}src` }), ` ${name}: TODO in src`, name);
    assert.equal(call('bash', { command: ' '.repeat(1_000_000), cwd: '/repo' }), ' bash: /repo', 'blank throughout');
  });

  it('looks for the end of a leading escape sequence only within a bounded prefix of the argument', () => {
    // Text after a terminator megabytes away can only reach the preview if the whole argument was scanned on this render.
    const far = `\x1b]${'x'.repeat(4_000_000)}\x07echo far`;
    const cases: [Record<string, unknown>, string][] = [
      [{ command: far }, ' bash'],
      [{ command: far, cwd: '/repo' }, ' bash: /repo'],
      [{ other: far }, ' bash'],
    ];
    for (const [args, expected] of cases) {
      const line = rawCall('bash', args);
      assert.equal(visible([line])[0], expected, JSON.stringify(visible([line])[0]).slice(0, 200));
      assert.ok(!/[\x07\x80-\x9f]/.test(line), JSON.stringify(line).slice(0, 200));
      assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(line.replace(/\x1b\[[0-9;]*m/g, '')), JSON.stringify(line).slice(0, 200));
    }
    const row = callRow('bash', { command: '\x1b]' });
    for (const length of [10, 1_000, 100_000, 2_000_000]) {
      row.updateArgs({ command: `\x1b]${'x'.repeat(length)}` });
      const lines = minimalLines(row);
      assert.deepEqual(visible(lines), [' bash'], String(length));
      assert.ok(!/[\x07\x80-\x9f]/.test(lines[0]!), `${length}: ${JSON.stringify(lines[0]).slice(0, 200)}`);
      assert.ok(
        !/[\x00-\x1f\x7f-\x9f]/.test(lines[0]!.replace(/\x1b\[[0-9;]*m/g, '')),
        `${length}: ${JSON.stringify(lines[0]).slice(0, 200)}`,
      );
    }
  });

  it('treats an argument whose leading escape sequence ends beyond the scan window as blank', () => {
    const hidden = `\x1b]0;${'p'.repeat(2000)}\x07echo hi`;
    const cases: [string, Record<string, unknown>, string][] = [
      ['bash', { command: hidden, cwd: '/repo' }, ' bash: /repo'],
      ['bash', { command: hidden }, ' bash'],
      ['bash', { command: hidden, timeout: 5 }, ' bash'],
      ['grep', { pattern: 'TODO', path: hidden }, ' grep: TODO'],
      ['mcp__server__tool', { first: hidden, second: 'next' }, ' mcp__server__tool: next'],
    ];
    for (const [name, args, expected] of cases) {
      const line = rawCall(name, args);
      const shown = visible([line])[0]!;
      assert.equal(shown, expected, `${name} ${Object.keys(args).join(',')}: ${JSON.stringify(shown).slice(0, 120)}`);
      assert.ok(!shown.includes('0;') && !shown.includes('pp'), JSON.stringify(shown).slice(0, 120));
      assert.ok(!/[\x07\x80-\x9f]/.test(line), JSON.stringify(line).slice(0, 200));
    }
  });

  it('still skips short terminated escape sequences ahead of a preferred argument', () => {
    assert.equal(call('bash', { command: `${'\x1b]0;title\x07'.repeat(1000)}echo chosen`, cwd: '/repo' }), ' bash: echo chosen');
  });

  const assertCleanRow = (line: string, label: string) => {
    assert.ok(!/[\x07\x80-\x9f]/.test(line), `${label}: ${JSON.stringify(line).slice(0, 200)}`);
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(line.replace(/\x1b\[[0-9;]*m/g, '')), `${label}: ${JSON.stringify(line).slice(0, 200)}`);
  };

  it('cuts the preview at an escape sequence that does not end within the examined text', () => {
    const payload = 'p'.repeat(2000);
    const cases: [string, string, string][] = [
      ['ESC OSC', `echo hi \x1b]0;${payload}`, ' bash: echo hi'],
      ['ESC OSC with a short payload', 'echo hi \x1b]0;title', ' bash: echo hi'],
      ['C1 OSC', `echo hi \x9d0;${payload}`, ' bash: echo hi'],
      ['C1 OSC with a short payload', 'echo hi \x9d0;title', ' bash: echo hi'],
      ['ESC CSI', 'echo hi \x1b[?25;\x07payload', ' bash: echo hi'],
      ['C1 CSI', 'echo hi \x9b?25;\x07payload', ' bash: echo hi'],
      ['OSC terminated beyond the raw slice', `echo hi \x1b]0;${payload}\x07tail`, ' bash: echo hi'],
      ['C1 OSC terminated beyond the raw slice', `echo hi \x9d0;${payload}\x9ctail`, ' bash: echo hi'],
      ['after complete sequences', `echo \x1b[1mbold\x1b[0m \x1b]0;${payload}`, ' bash: echo bold'],
      ['introducer near the end of the raw slice', `${'x'.repeat(150)} \x1b]0;${'p'.repeat(1000)}\x07tail`, ` bash: ${'x'.repeat(150)}`],
    ];
    for (const [label, command, expected] of cases) {
      const line = rawCall('bash', { command, cwd: '/repo' }, 300);
      const shown = visible([line])[0]!;
      assert.equal(shown, expected, `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
      for (const text of ['0;', 'pp', 'title', 'payload', 'tail', '?', '['])
        assert.ok(!shown.includes(text), `${label} shows ${text}: ${JSON.stringify(shown).slice(0, 120)}`);
      assertCleanRow(line, label);
    }
  });

  it('cuts at an incomplete escape sequence in the path of grep and find and in an unknown tool argument', () => {
    const cut = `src \x1b]0;${'p'.repeat(2000)}`;
    for (const name of ['grep', 'find']) {
      const line = rawCall(name, { pattern: 'TODO', path: cut });
      assert.equal(visible([line])[0], ` ${name}: TODO in src`, name);
      assertCleanRow(line, name);
    }
    const line = rawCall('mcp__server__tool', { first: 'first \x9b?25;\x07payload', second: 'second' });
    assert.equal(visible([line])[0], ' mcp__server__tool: first');
    assertCleanRow(line, 'unknown tool');
  });

  it('falls back to another argument or the bare tool name when the cut leaves the argument blank', () => {
    const cases: [string, string, Record<string, unknown>, string][] = [
      ['repeated unterminated OSC', 'bash', { command: `\x1b${']0;x'.repeat(500)}`, cwd: '/repo' }, ' bash: /repo'],
      ['C1 OSC at the start', 'bash', { command: '\x9d0;title', cwd: '/repo' }, ' bash: /repo'],
      ['C1 OSC at the start, no other argument', 'bash', { command: '\x9d0;title' }, ' bash'],
      ['blank text before a C1 OSC', 'bash', { command: ' \x07\n \x9d0;title', cwd: '/repo' }, ' bash: /repo'],
      ['complete sequence before an unterminated one', 'bash', { command: `\x1b[31m \x9d0;${'p'.repeat(2000)}` }, ' bash'],
      ['C1 CSI at the start', 'bash', { command: '\x9b?25;\x07payload', cwd: '/repo' }, ' bash: /repo'],
      ['blank path', 'grep', { pattern: 'TODO', path: '\x9d0;title' }, ' grep: TODO'],
      ['unknown tool', 'mcp__server__tool', { first: '\x9d0;title', second: 'next' }, ' mcp__server__tool: next'],
    ];
    for (const [label, name, args, expected] of cases) {
      const line = rawCall(name, args);
      const shown = visible([line])[0]!;
      assert.equal(shown, expected, `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
      assert.ok(!shown.includes('0;') && !shown.includes('title') && !shown.includes('payload'), label);
      assertCleanRow(line, label);
    }
  });

  it('still removes complete escape sequences after the start whole and keeps the text after them', () => {
    const cases: [string, string][] = [
      ['echo a\x1b[31mred\x1b[0m b', ' bash: echo ared b'],
      ['echo \x9b31mred\x9b0m b', ' bash: echo red b'],
      ['echo \x1b]8;;http://x\x07link\x1b]8;;\x07 done', ' bash: echo link done'],
      ['echo \x1b]0;title\x1b\\ done', ' bash: echo done'],
      ['echo \x1b]0;title\x9c done', ' bash: echo done'],
    ];
    for (const [command, expected] of cases) {
      const line = rawCall('bash', { command });
      assert.equal(visible([line])[0], expected, JSON.stringify(command).slice(0, 120));
      assertCleanRow(line, JSON.stringify(command).slice(0, 120));
    }
  });

  // ECMA-48: CSI is parameter bytes 0x30-0x3f, intermediate bytes 0x20-0x2f, then a final byte 0x40-0x7e;
  // OSC, DCS, SOS, PM and APC end at ST (OSC also at BEL); other ESC sequences are intermediates, then 0x30-0x7e.
  const completeSequences: [string, string][] = [
    ['ESC CSI final p', '\x1b[p'],
    ['C1 CSI final p', '\x9bp'],
    ['ESC CSI private parameter, final h', '\x1b[?25h'],
    ['C1 CSI private parameter, final h', '\x9b?25h'],
    ['ESC CSI final ~', '\x1b[2~'],
    ['C1 CSI final ~', '\x9b2~'],
    ['ESC CSI final @', '\x1b[@'],
    ['C1 CSI final @', '\x9b@'],
    ['ESC CSI final `', '\x1b[5`'],
    ['ESC CSI every parameter byte', '\x1b[0123456789:;<=>?m'],
    ['C1 CSI every parameter byte', '\x9b0123456789:;<=>?m'],
    ['ESC CSI intermediate byte', '\x1b[1 q'],
    ['C1 CSI intermediate bytes', '\x9b1 !$p'],
    ['ESC OSC ended by BEL', '\x1b]0;payload\x07'],
    ['ESC OSC ended by ESC ST', '\x1b]0;payload\x1b\\'],
    ['C1 OSC ended by C1 ST', '\x9d0;payload\x9c'],
    ['C1 OSC ended by BEL', '\x9d0;payload\x07'],
    ['ESC DCS ended by ESC ST', '\x1bP1;2|payload\x1b\\'],
    ['C1 DCS ended by C1 ST', '\x901;2|payload\x9c'],
    ['ESC DCS ended by C1 ST', '\x1bP1;2|payload\x9c'],
    ['C1 DCS ended by ESC ST', '\x901;2|payload\x1b\\'],
    ['ESC SOS', '\x1bXpayload\x1b\\'],
    ['C1 SOS', '\x98payload\x9c'],
    ['ESC PM', '\x1b^payload\x1b\\'],
    ['C1 PM', '\x9epayload\x9c'],
    ['ESC APC', '\x1b_payload\x1b\\'],
    ['C1 APC', '\x9fpayload\x9c'],
    ['ESC final 7', '\x1b7'],
    ['ESC final =', '\x1b='],
    ['ESC final c', '\x1bc'],
    ['ESC intermediate (, final B', '\x1b(B'],
    ['ESC intermediate #, final 8', '\x1b#8'],
  ];
  const incompleteSequences: [string, string][] = [
    ['ESC CSI without a final byte', '\x1b[?25;'],
    ['C1 CSI without a final byte', '\x9b?25;'],
    ['bare ESC CSI', '\x1b['],
    ['bare C1 CSI', '\x9b'],
    ['ESC CSI ending in an intermediate byte', '\x1b[1 '],
    ['ESC CSI with a parameter byte after an intermediate byte', '\x1b[1 2payload'],
    ['C1 CSI with a parameter byte after an intermediate byte', '\x9b1 2payload'],
    ['ESC CSI interrupted by a control character', '\x1b[1;2\x07payload'],
    ['C1 CSI interrupted by a control character', '\x9b1;2\npayload'],
    ['ESC CSI interrupted by a non-ASCII character', '\x1b[12\u00e9payload'],
    ['ESC OSC', '\x1b]0;payload'],
    ['C1 OSC', '\x9d0;payload'],
    ['ESC DCS', '\x1bP1;2|payload'],
    ['C1 DCS', '\x901;2|payload'],
    ['ESC DCS ended only by BEL', '\x1bP1;2|payload\x07 tail'],
    ['C1 DCS ended only by BEL', '\x901;2|payload\x07 tail'],
    ['ESC SOS', '\x1bXpayload'],
    ['C1 SOS', '\x98payload'],
    ['ESC PM', '\x1b^payload'],
    ['C1 PM', '\x9epayload'],
    ['ESC APC', '\x1b_payload'],
    ['C1 APC', '\x9fpayload'],
    ['C1 APC ended only by BEL', '\x9fpayload\x07 tail'],
    ['bare ESC', '\x1b'],
    ['ESC intermediate without a final byte', '\x1b('],
    ['ESC intermediate interrupted by a control character', '\x1b(\x07payload'],
  ];
  const leaked = ['payload', 'tail', '25', '|', '?', ';', '[', '(', '~', '@', '`'];

  it('removes a complete escape sequence of each ECMA-48 kind after the start and keeps the text after it', () => {
    for (const [label, sequence] of completeSequences) {
      const line = rawCall('bash', { command: `echo a ${sequence} tail`, cwd: '/repo' }, 300);
      const shown = visible([line])[0]!;
      assert.equal(shown, ' bash: echo a tail', `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
      assertCleanRow(line, label);
    }
  });

  it('skips a complete escape sequence of each ECMA-48 kind at the start of an argument', () => {
    for (const [label, sequence] of completeSequences) {
      const line = rawCall('bash', { command: `${sequence}echo chosen`, cwd: '/repo' }, 300);
      const shown = visible([line])[0]!;
      assert.equal(shown, ' bash: echo chosen', `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
      assertCleanRow(line, label);
    }
  });

  it('cuts the preview at an incomplete escape sequence of each ECMA-48 kind after the start', () => {
    for (const [label, sequence] of incompleteSequences) {
      const line = rawCall('bash', { command: `echo a ${sequence}`, cwd: '/repo' }, 300);
      const shown = visible([line])[0]!;
      assert.equal(shown, ' bash: echo a', `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
      for (const text of leaked) assert.ok(!shown.includes(text), `${label} shows ${text}: ${JSON.stringify(shown)}`);
      assertCleanRow(line, label);
    }
  });

  it('treats an argument that starts with an incomplete escape sequence of each ECMA-48 kind as blank', () => {
    for (const [label, sequence] of incompleteSequences) {
      for (const [args, expected] of [
        [{ command: sequence, cwd: '/repo' }, ' bash: /repo'],
        [{ command: sequence }, ' bash'],
      ] as const) {
        const line = rawCall('bash', args, 300);
        const shown = visible([line])[0]!;
        assert.equal(shown, expected, `${label}: ${JSON.stringify(shown).slice(0, 120)}`);
        assertCleanRow(line, label);
      }
    }
  });

  it('keeps the cut while an unterminated escape sequence streams in after the start', () => {
    const row = callRow('bash', { command: 'echo hi' });
    for (const length of [0, 1, 10, 1_000, 100_000, 2_000_000]) {
      row.updateArgs({ command: `echo hi \x1b]0;${'p'.repeat(length)}` });
      const lines = minimalLines(row);
      assert.deepEqual(visible(lines), [' bash: echo hi'], String(length));
      assertCleanRow(lines[0]!, String(length));
    }
  });

  it('draws the tool name alone when no argument qualifies', () => {
    for (const args of [{}, null, [], ['a'], 'string', { n: 1, flag: false, obj: { s: 'x' }, list: ['x'], blank: ' ' }])
      assert.equal(call('bash', args), ' bash', JSON.stringify(args));
  });

  it('collapses a multi-line value to one line', () => {
    assert.equal(call('bash', { command: 'echo a &&\n  echo b\r\n\techo c\n' }), ' bash: echo a && echo b echo c');
  });

  it('keeps control characters and escape sequences from an argument out of the line', () => {
    const hostile = 'a\x07b \x1b[31mred\x1b[0m \x9b31mc1\x7f \x1b]8;;http://x\x07link\x1b]8;;\x07 cr\r';
    const line = rawCall('bash', { command: hostile });
    assert.ok(line.includes(theme.fg('muted', 'ab red c1 link cr')), JSON.stringify(line));
    assert.ok(!/[\x00-\x1a\x1c-\x1f\x7f-\x9f]/.test(line), JSON.stringify(line));
    assert.ok(!/[\x00-\x1f\x7f-\x9f]/.test(line.replace(/\x1b\[[0-9;]*m/g, '')), JSON.stringify(line));
    assert.ok(!line.includes('http://x'), JSON.stringify(line));
  });

  it('removes SGR sequences whole', () => {
    const line = rawCall('bash', { command: '\x1b[31mred\x1b[0m' });
    assert.equal(visible([line])[0], ' bash: red');
    assert.ok(line.includes(theme.fg('muted', 'red')), JSON.stringify(line));
  });

  it('caps the preview at 200 characters', () => {
    assert.equal(call('codemode', { code: 'x'.repeat(200) }, 1000), ` codemode: ${'x'.repeat(200)}`);
    assert.equal(call('codemode', { code: 'x'.repeat(201) }, 1000), ` codemode: ${'x'.repeat(197)}...`);
    assert.equal(call('codemode', { code: 'x'.repeat(100_000) }, 1000), ` codemode: ${'x'.repeat(197)}...`);
  });

  it('colors the preview muted, one space after the colon', () => {
    const line = rawCall('bash', { command: 'ls -la' });
    assert.ok(line.includes(theme.fg('muted', 'ls -la')), JSON.stringify(line));
    assert.equal(visible([line])[0], ' bash: ls -la');
  });

  it('keeps the call line one row at a narrow width', () => {
    for (const width of [10, 20, 30]) {
      const lines = minimalLines(callRow('bash', { command: `${'word '.repeat(200)}\nend` }), width);
      assert.equal(lines.length, 1, String(width));
      assert.ok(visibleWidth(lines[0]!) <= width, `${width}: ${JSON.stringify(lines[0])}`);
      assert.equal(visible(lines)[0], ` ${visible([truncateToWidth(`bash: ${'word '.repeat(200)}end`.slice(0, 220), width - 2)])[0]}`);
    }
  });

  it('follows the arguments as they stream in', () => {
    const row = callRow('bash', {});
    assert.equal(visible(minimalLines(row))[0], ' bash');
    row.updateArgs({ command: 'ls' });
    assert.equal(visible(minimalLines(row))[0], ' bash: ls');
    row.updateArgs({ command: 'ls -la' });
    assert.equal(visible(minimalLines(row))[0], ' bash: ls -la');
  });

  it('leaves the off style unchanged', () => {
    const args = { command: `echo \x1b[31mred\x1b[0m ${'x'.repeat(300)}` };
    const { resolve } = collapse(() => 'off');
    const row = mount(
      'bash',
      resolve('bash', () => tools.bash!.def),
      args,
    );
    const plain = mount('bash', tools.bash!.def, args);
    assert.deepEqual(row.render(WIDTH), plain.render(WIDTH));
  });
});

describe('collapse renderer: fallback rows of untrusted text', () => {
  const HOSTILE = 'a\x1b]0;x\x07b\x1b[31mc\x9b2Jd\x85e\rf\x7fg';
  const LEAKS = ['\x1b]0;', '\x07', '\x1b[31m', '\x9b', '\x85', '\r', '\x7f'];
  const leaks = (lines: readonly string[]) => LEAKS.filter((leak) => lines.join('\n').includes(leak));

  for (const expanded of [false, true]) {
    it(`the generic call header draws argument keys and values without control characters (expanded: ${expanded})`, () => {
      const { resolve } = collapse(() => 'off');
      const row = mount(
        'raw',
        resolve('raw', () => ({})),
        { [`k${HOSTILE}`]: HOSTILE },
      );
      row.setExpanded(expanded);
      assert.deepEqual(leaks(row.render(WIDTH)), []);
      stopTimers();
    });
  }

  it('the generic result output removes DEL and C1 controls as well as C0 controls', () => {
    const { resolve } = collapse(() => 'off');
    const row = mount(
      'raw',
      resolve('raw', () => ({})),
      {},
    );
    row.updateResult(result('x\x85y\x7fz\x9c\x80w') as never, false);
    const lines = row.render(WIDTH);
    assert.doesNotMatch(lines.join('\n'), /[\u007f-\u009f]/);
    assert.ok(
      lines.some((line) => line.includes('xyzw')),
      JSON.stringify(lines),
    );
    stopTimers();
  });

  for (const expanded of [false, true]) {
    it(`the generic result output draws a hidden image's MIME type on one row without control characters (expanded: ${expanded})`, () => {
      const { resolve } = collapse(() => 'off');
      const row = mount(
        'raw',
        resolve('raw', () => ({})),
        {},
      );
      row.setExpanded(expanded);
      const image = { type: 'image', data: PNG_1X1, mimeType: 'image/png\x7f\x1b[31m\x9b2J\nx' };
      row.updateResult({ content: [{ type: 'text', text: 'pic' }, image], isError: false } as never, false);
      const lines = row.render(WIDTH);
      assert.deepEqual(leaks(lines), [], JSON.stringify(lines));
      assert.ok(!lines.join('\n').includes('\x7f'), JSON.stringify(lines));
      const label = lines.find((line) => line.includes('image/png'));
      assert.ok(label, `the image label is drawn: ${JSON.stringify(lines)}`);
      assert.match(label, /image\/png.*x/, `the MIME type is drawn on one row: ${JSON.stringify(lines)}`);
      stopTimers();
    });
  }
});

describe('collapse-tool-output extension', () => {
  it('registers one tool renderer resolver and the /collapse command', () => {
    const { resolvers, registrations } = setup();
    assert.equal(resolvers.length, 1);
    assert.ok(registrations.commands.get('collapse'));
  });

  it('starts with minimal by default', async () => {
    const { start, log, row } = setup();
    await start();
    assert.deepEqual(log, []);
    assert.equal(styleOf(row()), 'minimal');
  });

  it('starts with the configured style when none is stored', async () => {
    for (const style of STYLES) {
      const { start, log, row } = setup({ collapseToolOutput: { style } });
      await start();
      assert.deepEqual(log, [], style);
      assert.equal(styleOf(row()), style);
    }
  });

  it('reads the legacy settings one-line, summary and result as minimal, without a warning', async () => {
    for (const style of ['one-line', 'summary', 'result']) {
      const { start, log, row } = setup({ collapseToolOutput: { style } });
      await start();
      assert.deepEqual(log, [], style);
      assert.equal(styleOf(row()), 'minimal', style);
    }
  });

  it('starts with the stored style over the setting', async () => {
    for (const [stored, setting] of [
      ['off', {}],
      ['off', { collapseToolOutput: { style: 'minimal' } }],
      ['minimal', { collapseToolOutput: { style: 'off' } }],
    ] as const) {
      const agentDir = newAgentDir();
      storeStyle(agentDir, { style: stored });
      const { start, log, row } = setup(setting, { agentDir });
      await start();
      assert.deepEqual(log, [], stored);
      assert.equal(styleOf(row()), stored);
    }
  });

  it('reads the legacy stored styles one-line and summary as minimal, without a warning or rewriting the file', async () => {
    for (const legacy of ['one-line', 'summary']) {
      const agentDir = newAgentDir();
      storeStyle(agentDir, { style: legacy });
      const { start, log, row } = setup({ collapseToolOutput: { style: 'off' } }, { agentDir });
      assert.equal(styleOf(row()), 'minimal', legacy);
      await start();
      assert.deepEqual(log, [], legacy);
      assert.equal(styleOf(row()), 'minimal', legacy);
      assert.deepEqual(storedStyle(agentDir), { style: legacy }, legacy);
    }
  });

  it('rewrites a legacy stored style on the next switch', async () => {
    const agentDir = newAgentDir();
    storeStyle(agentDir, { style: 'summary' });
    const { start, command } = setup({}, { agentDir });
    await start();
    await command('minimal');
    assert.deepEqual(storedStyle(agentDir), { style: 'minimal' });
  });

  it('falls back to the setting when the stored style is unusable', async () => {
    for (const content of ['not json', '{"style":"hidden"}', '{"style":"result"}', '{"style":"Minimal"}']) {
      const agentDir = newAgentDir();
      storeStyle(agentDir, content);
      const { start, log, row } = setup({ collapseToolOutput: { style: 'off' } }, { agentDir });
      await start();
      assert.deepEqual(log, [], content);
      assert.equal(styleOf(row()), 'off', content);
    }
  });

  it('styles rows pi draws before session_start with the setting, as on /reload and /resume', async () => {
    const { row } = setup({ collapseToolOutput: { style: 'off' } });
    assert.equal(styleOf(row()), 'off');
  });

  it('styles rows pi draws before session_start with the stored style over the setting', async () => {
    const agentDir = newAgentDir();
    storeStyle(agentDir, { style: 'off' });
    const { row } = setup({ collapseToolOutput: { style: 'minimal' } }, { agentDir });
    assert.equal(styleOf(row()), 'off');
  });

  it('styles rows pi draws before session_start with the stored style while the settings are unreadable', async () => {
    const agentDir = newAgentDir();
    storeStyle(agentDir, { style: 'off' });
    const { row } = setup({ collapseToolOutput: { style: 'minimal' } }, { agentDir, bound: false });
    assert.equal(styleOf(row()), 'off');
  });

  it('redraws rows drawn before session_start once the session starts', async () => {
    const { row, start, runtime } = setup({ collapseToolOutput: { style: 'off' } }, { bound: false });
    const early = row();
    assert.equal(styleOf(early), 'minimal');
    runtime.bound = true;
    await start();
    assert.equal(styleOf(early), 'off');
  });

  it('reads the stored style at most once before session_start while the settings are unreadable, and again at session_start', async () => {
    const { row, start, runtime, agentDir } = setup({ collapseToolOutput: { style: 'minimal' } }, { bound: false });
    const early = row();
    storeStyle(agentDir, { style: 'off' });
    const later = row();
    assert.deepEqual([styleOf(early), styleOf(later)], ['minimal', 'minimal']);
    runtime.bound = true;
    await start();
    assert.deepEqual([styleOf(early), styleOf(later)], ['off', 'off']);
  });

  it('redraws rows drawn before the settings were readable even after a later read succeeds', async () => {
    const { row, start, runtime } = setup({ collapseToolOutput: { style: 'off' } }, { bound: false });
    const early = row();
    runtime.bound = true;
    const late = row();
    assert.equal(styleOf(late), 'off');
    await start();
    assert.deepEqual([styleOf(early), styleOf(late)], ['off', 'off']);
  });

  it('does not redraw rows at session start when their style is unchanged', async () => {
    const { resolvers, start } = setup({ collapseToolOutput: { style: 'off' } });
    let calls = 0;
    const def: ToolRenderers = {
      renderCall: () => {
        calls++;
        return text('CALL');
      },
    };
    mount(
      'counted',
      resolvers[0]!('counted', () => def),
    ).render(WIDTH);
    const before = calls;
    await start();
    assert.equal(calls, before);
  });

  it('warns about an unknown setting without the control characters or line breaks in its key', async () => {
    const key = 'k\x1b]0;x\x07\x1b[31m\x9b2J\x85\r\x7f\nz';
    const { start, log } = setup({ collapseToolOutput: { [key]: 1 } });
    await start();
    const warnings = log.filter((entry) => entry.startsWith('warning '));
    assert.equal(warnings.length, 1);
    assert.doesNotMatch(warnings[0]!, /[\u0000-\u001f\u007f-\u009f]/);
  });

  it('warns about an unknown /collapse style without the control characters or line breaks in its name', async () => {
    const { start, log, command } = setup();
    await start();
    log.length = 0;
    await command('k\x1b]0;x\x07\x1b[31m\x9b2J\x85\r\x7f\nz');
    assert.equal(log.length, 1);
    assert.match(log[0]!, /^warning Unknown style/);
    assert.doesNotMatch(log[0]!, /[\u0000-\u001f\u007f-\u009f]/);
  });

  it('warns about invalid settings, including the removed style hidden', async () => {
    for (const style of ['nope', 'hidden']) {
      const { start, log } = setup({ collapseToolOutput: { style } });
      await start();
      assert.ok(log.includes('warning Setting collapseToolOutput.style must be one of minimal, off; using "minimal".'), style);
      assert.deepEqual(statusCalls(log), [], style);
    }
  });

  it('/collapse <style> switches, redraws rows already on screen and stores the style', async () => {
    const { start, log, command, row, agentDir } = setup();
    await start();
    const mounted = row();
    assert.equal(styleOf(mounted), 'minimal');
    log.length = 0;
    await command(' off ');
    assert.deepEqual(log, []);
    assert.equal(styleOf(mounted), 'off');
    assert.deepEqual(storedStyle(agentDir), { style: 'off' });
    log.length = 0;
    await command('minimal');
    assert.deepEqual(log, []);
    assert.equal(styleOf(mounted), 'minimal');
    assert.deepEqual(storedStyle(agentDir), { style: 'minimal' });
  });

  it('/collapse rejects an unknown style, including the removed and renamed ones, and stores nothing', async () => {
    const { start, log, command, row, agentDir } = setup();
    await start();
    const mounted = row();
    for (const arg of ['tiny', 'hidden', 'result', 'one-line', 'summary', 'Off', 'Minimal']) {
      log.length = 0;
      await command(arg);
      assert.deepEqual(log, [UNKNOWN(arg)], arg);
      assert.equal(styleOf(mounted), 'minimal', arg);
      assert.equal(storedStyle(agentDir), undefined, arg);
    }
  });

  it('/collapse without a style opens a picker in the TUI, and the pick is stored', async () => {
    const { start, log, ctx, command, row, agentDir } = setup();
    await start();
    log.length = 0;
    await command('', ctx('tui', 'off'));
    assert.deepEqual(log, ['select Collapsed tool output (current: minimal): minimal,off']);
    assert.equal(styleOf(row()), 'off');
    assert.deepEqual(storedStyle(agentDir), { style: 'off' });
  });

  it('/collapse picker offers minimal, and picking it applies and stores it', async () => {
    const { start, log, ctx, command, row, agentDir } = setup({ collapseToolOutput: { style: 'off' } });
    await start();
    const mounted = row();
    log.length = 0;
    await command('', ctx('tui', 'minimal'));
    assert.deepEqual(log, ['select Collapsed tool output (current: off): minimal,off']);
    assert.equal(styleOf(mounted), 'minimal');
    assert.deepEqual(storedStyle(agentDir), { style: 'minimal' });
  });

  it('/collapse picker applies off over the default', async () => {
    const { start, log, ctx, command, row, agentDir } = setup();
    await start();
    const mounted = row();
    log.length = 0;
    await command('', ctx('tui', 'off'));
    assert.deepEqual(log, ['select Collapsed tool output (current: minimal): minimal,off']);
    assert.equal(styleOf(mounted), 'off');
    assert.deepEqual(storedStyle(agentDir), { style: 'off' });
  });

  it('/collapse picker cancelled changes and stores nothing', async () => {
    const { start, log, ctx, command, agentDir, row } = setup();
    await start();
    const mounted = row();
    log.length = 0;
    await command('', ctx('tui', undefined));
    assert.deepEqual(log, ['select Collapsed tool output (current: minimal): minimal,off']);
    assert.equal(storedStyle(agentDir), undefined);
    assert.equal(styleOf(mounted), 'minimal');
  });

  it('/collapse without a style reports the style outside the TUI instead of opening a picker', async () => {
    const { start, log, ctx, command } = setup();
    await start('rpc');
    log.length = 0;
    await command('', ctx('rpc'));
    assert.deepEqual(log, ['info Collapsed tool output: minimal. Pass a style: /collapse minimal|off']);
  });

  it('completes style names', () => {
    const { registrations } = setup();
    const complete = registrations.commands.get('collapse')!.getArgumentCompletions!;
    assert.deepEqual(complete('m'), [{ value: 'minimal', label: 'minimal' }]);
    assert.deepEqual(complete('o'), [{ value: 'off', label: 'off' }]);
    assert.deepEqual(complete(''), [
      { value: 'minimal', label: 'minimal' },
      { value: 'off', label: 'off' },
    ]);
    assert.equal(complete('su'), null);
    assert.equal(complete('h'), null);
  });

  it('binds ctrl+alt+c to toggle between minimal and off, storing each switch', async () => {
    const { start, log, ctx, registrations, agentDir, row } = setup();
    await start();
    const mounted = row();
    const shown: string[] = [];
    const shortcut = registrations.shortcuts.get('ctrl+alt+c');
    assert.ok(shortcut);
    assert.equal(shortcut.description, 'Toggle the collapsed tool output style');
    log.length = 0;
    const stored: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      process.env.PI_CODING_AGENT_DIR = agentDir;
      await shortcut.handler(ctx('tui'));
      stored.push(storedStyle(agentDir));
      shown.push(styleOf(mounted));
    }
    assert.deepEqual(shown, ['off', 'minimal', 'off', 'minimal']);
    assert.deepEqual(log, []);
    assert.deepEqual(stored, [{ style: 'off' }, { style: 'minimal' }, { style: 'off' }, { style: 'minimal' }]);
  });

  it('binds the configured key, or none', async () => {
    const custom = setup({ collapseToolOutput: { shortcut: 'f6' } });
    await custom.start();
    assert.deepEqual([...custom.registrations.shortcuts.keys()], ['f6']);
    const none = setup({ collapseToolOutput: { shortcut: null } });
    await none.start();
    assert.equal(none.registrations.shortcuts.size, 0);
  });

  it('a switch outlasts the session: the next session_start keeps the stored style over the setting', async () => {
    for (const [setting, switched] of [
      ['minimal', 'off'],
      ['off', 'minimal'],
    ] as const) {
      const { start, log, command, row } = setup({ collapseToolOutput: { style: setting } });
      await start();
      await command(switched);
      log.length = 0;
      await start();
      assert.deepEqual(log, [], switched);
      assert.equal(styleOf(row()), switched);
    }
  });

  it('a new session starts with the style the last switch stored', async () => {
    const first = setup({ collapseToolOutput: { style: 'minimal' } });
    await first.start();
    await first.command('off');
    const second = setup({ collapseToolOutput: { style: 'minimal' } }, { agentDir: first.agentDir });
    assert.equal(styleOf(second.row()), 'off');
    await second.start();
    assert.deepEqual(second.log, []);
    assert.equal(styleOf(second.row()), 'off');
  });

  it("a running session picks up another session's switch at its next session_start, not before", async () => {
    const first = setup();
    const second = setup({}, { agentDir: first.agentDir });
    await first.start();
    await second.start();
    const secondRow = second.row();
    await first.command('off');
    assert.equal(styleOf(secondRow), 'minimal');
    second.log.length = 0;
    await second.start();
    assert.deepEqual(second.log, []);
    assert.equal(styleOf(secondRow), 'off');
  });

  it('a switch whose style cannot be stored still applies to the session and warns once', async () => {
    const { start, log, command, row, ctx, registrations } = setup({}, { agentDir: unwritableAgentDir() });
    await start();
    const mounted = row();
    log.length = 0;
    await command('off');
    assert.equal(log.filter((line) => line.startsWith('warning ')).length, 1, log.join('\n'));
    assert.equal(log.length, 1, log.join('\n'));
    assert.equal(styleOf(mounted), 'off');
    log.length = 0;
    await command('', ctx('tui', 'minimal'));
    assert.equal(log.filter((line) => line.startsWith('warning ')).length, 1, log.join('\n'));
    assert.equal(styleOf(mounted), 'minimal');
    log.length = 0;
    await registrations.shortcuts.get('ctrl+alt+c')!.handler(ctx('tui'));
    assert.equal(log.filter((line) => line.startsWith('warning ')).length, 1, log.join('\n'));
    assert.equal(styleOf(mounted), 'off');
  });

  it('a switch whose style cannot be stored notifies nothing without a UI', async () => {
    const { start, log, command, ctx } = setup({}, { agentDir: unwritableAgentDir() });
    await start('print');
    log.length = 0;
    await command('off', ctx('print'));
    assert.deepEqual(log, []);
  });

  it('a switch whose style cannot be stored still redraws the row in a TUI session', async () => {
    const { start, command, row } = setup({}, { agentDir: unwritableAgentDir() });
    await start();
    const mounted = row();
    await command('off');
    assert.equal(styleOf(mounted), 'off');
  });

  it('never sets a footer status, in any style or mode, at session start or on a switch', async () => {
    for (const mode of ['tui', 'rpc', 'print'] as const) {
      for (const style of STYLES) {
        const { start, log, command, ctx, registrations } = setup({ collapseToolOutput: { style } });
        await start(mode);
        for (const next of STYLES) await command(next, ctx(mode));
        await command('', ctx(mode, style));
        await registrations.shortcuts.get('ctrl+alt+c')!.handler(ctx(mode));
        assert.deepEqual(statusCalls(log), [], `${mode}/${style}`);
      }
    }
  });

  it('passes renderers through outside the TUI', async () => {
    for (const mode of ['rpc', 'print'] as const) {
      for (const style of STYLES) {
        const { start, resolvers, log } = setup({ collapseToolOutput: { style } });
        await start(mode);
        const def = tools.read!.def;
        assert.equal(
          resolvers[0]!('read', () => def),
          def,
          `${mode}/${style}`,
        );
        assert.deepEqual(log, [], `${mode}/${style}`);
      }
    }
  });

  it('a switch outside the TUI is stored and notifies nothing', async () => {
    const { start, log, command, ctx, agentDir } = setup();
    await start('rpc');
    log.length = 0;
    await command('off', ctx('rpc'));
    assert.deepEqual(log, []);
    assert.deepEqual(storedStyle(agentDir), { style: 'off' });
  });

  describe('session_start while the settings are unreadable', () => {
    it('does not throw, uses the stored style and binds the default shortcut', async () => {
      const agentDir = newAgentDir();
      storeStyle(agentDir, { style: 'off' });
      const { start, row, registrations } = setup({ collapseToolOutput: { style: 'minimal', shortcut: 'f6' } }, { agentDir, bound: false });
      await start();
      assert.equal(styleOf(row()), 'off');
      assert.deepEqual([...registrations.shortcuts.keys()], ['ctrl+alt+c']);
    });

    it('uses minimal when no style is stored', async () => {
      const { start, row, registrations } = setup({ collapseToolOutput: { style: 'off' } }, { bound: false });
      await start();
      assert.equal(styleOf(row()), 'minimal');
      assert.ok(registrations.shortcuts.get('ctrl+alt+c'));
    });

    it('the bound shortcut toggles from the effective style', async () => {
      const agentDir = newAgentDir();
      storeStyle(agentDir, { style: 'off' });
      const { start, row, ctx, registrations } = setup({}, { agentDir, bound: false });
      await start();
      const mounted = row();
      await registrations.shortcuts.get('ctrl+alt+c')!.handler(ctx('tui'));
      assert.equal(styleOf(mounted), 'minimal');
      assert.deepEqual(storedStyle(agentDir), { style: 'minimal' });
    });

    it('redraws a row drawn with the setting before the event when the effective style differs', async () => {
      const { start, row, runtime } = setup({ collapseToolOutput: { style: 'off' } });
      const early = row();
      assert.equal(styleOf(early), 'off');
      runtime.bound = false;
      await start();
      assert.equal(styleOf(early), 'minimal');
    });

    it('redraws a row drawn before the event when a style was stored since', async () => {
      const { start, row, agentDir } = setup({}, { bound: false });
      const early = row();
      assert.equal(styleOf(early), 'minimal');
      storeStyle(agentDir, { style: 'off' });
      await start();
      assert.equal(styleOf(early), 'off');
    });

    it('records the mode, so renderers pass through outside the TUI', async () => {
      for (const mode of ['rpc', 'print'] as const) {
        for (const stored of [undefined, 'off'] as const) {
          const agentDir = newAgentDir();
          if (stored) storeStyle(agentDir, { style: stored });
          const { start, resolvers, command, ctx, log } = setup({ collapseToolOutput: { style: 'off' } }, { agentDir, bound: false });
          await start(mode);
          const def = tools.read!.def;
          assert.equal(
            resolvers[0]!('read', () => def),
            def,
            `${mode}/${stored}`,
          );
          log.length = 0;
          await command('', ctx(mode));
          const reported =
            mode === 'rpc' ? [`info Collapsed tool output: ${stored ?? 'minimal'}. Pass a style: /collapse minimal|off`] : [];
          assert.deepEqual(log, reported, `${mode}/${stored}`);
        }
      }
    });
  });

  describe('an agent directory pi cannot resolve', () => {
    // pi 1.7.0's getAgentDir() throws ERR_INVALID_URL for this value.
    const UNRESOLVABLE = 'file://%';

    it('styles rows drawn before session_start with the setting', () => {
      const { row } = setup({ collapseToolOutput: { style: 'off' } }, { agentDir: UNRESOLVABLE });
      assert.equal(styleOf(row()), 'off');
    });

    it('starts with the setting and redraws rows drawn before session_start', async () => {
      const { start, row, runtime, registrations } = setup(
        { collapseToolOutput: { style: 'off' } },
        { agentDir: UNRESOLVABLE, bound: false },
      );
      const early = row();
      runtime.bound = true;
      await start();
      assert.equal(styleOf(early), 'off');
      assert.equal(styleOf(row()), 'off');
      assert.ok(registrations.shortcuts.get('ctrl+alt+c'));
    });

    it('a switch applies to the session and warns once, without a file path', async () => {
      const { start, log, command, row, ctx, registrations } = setup({}, { agentDir: UNRESOLVABLE });
      await start();
      const mounted = row();
      const switches: [string, () => Promise<unknown>, CollapseStyle][] = [
        ['command', () => command('off'), 'off'],
        ['picker', () => command('', ctx('tui', 'minimal')), 'minimal'],
        ['shortcut', async () => registrations.shortcuts.get('ctrl+alt+c')!.handler(ctx('tui')), 'off'],
      ];
      for (const [name, action, expected] of switches) {
        log.length = 0;
        await action();
        const notes = log.filter((line) => !line.startsWith('select '));
        assert.equal(notes.length, 1, `${name}: ${log.join('\n')}`);
        assert.ok(notes[0]!.startsWith('warning '), name);
        assert.ok(!notes[0]!.includes(STATE_FILE) && !notes[0]!.includes(UNRESOLVABLE), `${name}: ${notes[0]}`);
        assert.equal(styleOf(mounted), expected, name);
      }
    });

    it('a switch without a UI notifies nothing and does not throw', async () => {
      const { start, log, command, ctx } = setup({}, { agentDir: UNRESOLVABLE });
      await start('print');
      log.length = 0;
      await command('off', ctx('print'));
      assert.deepEqual(log, []);
    });
  });
});

describe('collapse storage failure warning', () => {
  /** The longest storage failure warning, in UTF-16 units, the extension hands to notify. */
  const MAX_WARNING_CHARS = 512;
  const PREFIX = 'Could not store the collapse style in ';
  const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
  /** An unwritable agent dir below a directory whose name holds escape sequences, controls and line breaks. */
  const hostileAgentDir = (name: string) => {
    const parent = join(newAgentDir(), name);
    mkdirSync(parent);
    writeFileSync(join(parent, 'file'), '');
    return join(parent, 'file', 'agent');
  };
  const warnings = (log: readonly string[]) =>
    log.filter((line) => line.startsWith('warning ')).map((line) => line.slice('warning '.length));

  it('removes controls and line breaks of the path and the error from the warning', async () => {
    const { start, log, command } = setup({}, { agentDir: hostileAgentDir('a\x1b[31mb\nc\x9b2Jd\x07e\x7ff\x1b]8;;x\x07g') });
    await start();
    log.length = 0;
    await command('off');
    const [warning, ...rest] = warnings(log);
    assert.deepEqual(rest, []);
    assert.ok(warning !== undefined, log.join('\n'));
    assert.doesNotMatch(warning, CONTROLS, JSON.stringify(warning));
    assert.ok(warning.startsWith(PREFIX), JSON.stringify(warning));
    assert.ok(warning.includes('a[31mb c2Jdef]8;;xg'), JSON.stringify(warning));
    assert.ok(warning.length <= MAX_WARNING_CHARS, String(warning.length));
  });

  it(`bounds the warning to ${MAX_WARNING_CHARS} characters for a long path`, async () => {
    const { start, log, command } = setup({}, { agentDir: hostileAgentDir(`${'p'.repeat(200)}\n${'q'.repeat(40)}`) });
    await start();
    log.length = 0;
    await command('off');
    const [warning] = warnings(log);
    assert.ok(warning !== undefined, log.join('\n'));
    assert.ok(warning.startsWith(PREFIX), JSON.stringify(warning));
    assert.doesNotMatch(warning, CONTROLS, JSON.stringify(warning));
    assert.ok(warning.length <= MAX_WARNING_CHARS, String(warning.length));
  });
});
