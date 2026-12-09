import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { visibleWidth } from '@earendil-works/pi-tui';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// Only pi-coding-agent is replaced; the layout is measured with pi-tui's own width functions.
const PI_CODING_AGENT = module(`export const parseSkillBlock = () => null;`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { promptRow } = await import('../extensions/prompt-search/prompts.ts');
const { singleLine } = await import('../lib/terminal.ts');

type SavedPrompt = Parameters<typeof createPromptPicker>[0]['prompts'][number];

/** The widest the project column may be, in terminal cells. */
const PROJECT_COLUMN_WIDTH = 20;
/** The prompt-text cells every row keeps once the width allows the cursor, the marker and this many cells. */
const MIN_PROMPT_CELLS = 20;
/** Shown before the preview of a prompt that pi would run as a shell or slash command when submitted. */
const COMMAND_MARKER = '[cmd] ';
const CURSOR_CELLS = 2;
const MIN_LAYOUT_WIDTH = CURSOR_CELLS + COMMAND_MARKER.length + MIN_PROMPT_CELLS;

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const keybindings = { matches: () => false };

const prompt = (text: string, cwd: string, i = 0): SavedPrompt => ({
  text,
  timestamp: new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString(),
  cwd,
  sessionId: 's',
  sessionFile: '/sessions/s.jsonl',
});

/** The prompt rows of a picker listing `prompts`, rendered at `width`: the lines between the input and the help. */
function rows(prompts: SavedPrompt[], width: number): string[] {
  const picker = createPromptPicker({
    prompts,
    query: '',
    tui: { requestRender: () => {} },
    theme: plainTheme,
    keybindings,
    done: () => {},
  });
  const lines = picker.render(width);
  return lines.slice(2, 2 + prompts.length);
}

const LONG_LABEL = `/work/${'p'.repeat(200)}`;
const WIDE_LABEL = `/work/${'項'.repeat(100)}`;
const CONTROL_LABEL = `/work/\x1b[2J\x1b]8;;http://x\x07${'c'.repeat(100)}\x07\x9b31m`;
const TEXT = 'abcdefghijklmnopqrstuvwxyz0123456789';
const WIDTHS = [MIN_LAYOUT_WIDTH, MIN_LAYOUT_WIDTH + 2, 40, 50, 60, 80, 120, 200];

describe('prompt picker row layout', () => {
  for (const [what, label] of [
    ['a long', LONG_LABEL],
    ['a wide-character', WIDE_LABEL],
    ['a control-character', CONTROL_LABEL],
  ] as const) {
    it(`keeps prompt text visible next to ${what} project label at every width`, () => {
      for (const width of WIDTHS) {
        for (const row of rows([prompt(TEXT, label, 0), prompt(TEXT, label, 1)], width)) {
          assert.ok(visibleWidth(row) <= width, `width ${width}: the row is ${visibleWidth(row)} cells wide`);
          assert.ok(row.includes(TEXT.slice(0, MIN_PROMPT_CELLS)), `width ${width}: the prompt text is cut off in ${JSON.stringify(row)}`);
        }
      }
    });
  }

  it('caps the project column at 20 cells', () => {
    const [long] = rows([prompt('x', LONG_LABEL)], 200);
    assert.ok(!long.includes('p'.repeat(PROJECT_COLUMN_WIDTH + 1)), `the long label is not capped: ${JSON.stringify(long)}`);
    assert.ok(long.includes('p'.repeat(PROJECT_COLUMN_WIDTH / 2)), 'the label is shown');

    const [wide] = rows([prompt('x', WIDE_LABEL)], 200);
    const wideCells = 2 * [...wide].filter((c) => c === '項').length;
    assert.ok(wideCells <= PROJECT_COLUMN_WIDTH, `the wide label spans ${wideCells} cells`);
    assert.ok(wideCells > 0, 'the label is shown');

    const [control] = rows([prompt('x', CONTROL_LABEL)], 200);
    assert.ok(
      !control.includes('c'.repeat(PROJECT_COLUMN_WIDTH + 1)),
      `the control-character label is not capped: ${JSON.stringify(control)}`,
    );
  });

  it('removes control characters from the project label', () => {
    for (const width of [MIN_LAYOUT_WIDTH, 80, 200]) {
      for (const row of rows([prompt(TEXT, CONTROL_LABEL)], width)) {
        // pi-tui's truncateToWidth closes a cut line with an SGR reset; every other control character came from the label.
        const own = row.replaceAll('\x1b[0m', '');
        assert.doesNotMatch(own, /[\u0000-\u001f\u007f-\u009f]/, `width ${width}: ${JSON.stringify(row)}`);
      }
    }
  });

  it('shows a short label in full, followed by the prompt text, at a normal width', () => {
    const [row] = rows([prompt('hello there', '/work/project')], 80);
    assert.match(row, /project {2}hello there$/);
  });
});

describe('prompt picker command marker', () => {
  // Pi trims a submitted prompt, then runs `!`/`!!` as shell commands and `/` as slash commands.
  const commands: [string, string, string][] = [
    ['a shell command', '!rm -rf build', '!rm -rf build'],
    ['a context-free shell command', '!!rm -rf build', '!!rm -rf build'],
    ['a slash command', '/quit', '/quit'],
    ['a shell command after spaces', '   !rm -rf build', '!rm -rf build'],
    ['a shell command after a tab', '\t!rm -rf build', '!rm -rf build'],
    ['a shell command after blank lines', '\n\n!rm -rf build', '!rm -rf build'],
    ['a shell command after a no-break space', '\u00a0!rm -rf build', '!rm -rf build'],
    ['a shell command after a byte-order mark', '\ufeff!rm -rf build', '!rm -rf build'],
    ['a shell command after a control character', '\x01!rm -rf build', '!rm -rf build'],
    ['a slash command after spaces', '  /new', '/new'],
  ];
  for (const [what, text, shown] of commands) {
    it(`marks ${what}`, () => {
      for (const width of [MIN_LAYOUT_WIDTH, 80, 200]) {
        for (const row of rows([prompt(text, LONG_LABEL, 0), prompt(text, '/work/a', 1)], width)) {
          assert.ok(
            row.includes(`${COMMAND_MARKER}${shown}`.slice(0, COMMAND_MARKER.length + 8)),
            `width ${width}: ${JSON.stringify(row)}`,
          );
        }
      }
    });
  }

  it('keeps the marker visible at narrow widths', () => {
    for (const width of [CURSOR_CELLS + COMMAND_MARKER.length, 10, 16, 24]) {
      for (const row of rows([prompt('!rm -rf build', LONG_LABEL, 0), prompt('!rm -rf build', LONG_LABEL, 1)], width)) {
        assert.ok(row.includes(COMMAND_MARKER.trimEnd()), `width ${width}: ${JSON.stringify(row)}`);
        assert.ok(visibleWidth(row) <= width, `width ${width}: the row is ${visibleWidth(row)} cells wide`);
      }
    }
  });

  for (const [what, text] of [
    ['ordinary text', 'explain the build'],
    ['text with a later exclamation mark', 'run !ls for me'],
    ['text with a later slash', 'open src/index.ts'],
  ] as const) {
    it(`does not mark ${what}`, () => {
      const [row] = rows([prompt(text, '/work/a')], 120);
      assert.ok(!row.includes(COMMAND_MARKER.trimEnd()), JSON.stringify(row));
      assert.ok(row.endsWith(text), JSON.stringify(row));
    });
  }
});

describe('prompt picker project label', () => {
  // promptRow's project is the label every row draws; it must be the basename made safe by singleLine.
  const labels: [string, string, string][] = [
    ['a newline', '/work/foo\nbar', 'foo bar'],
    ['a carriage return and newline', '/work/foo\r\nbar', 'foo bar'],
    ['a tab', '/work/foo\tbar', 'foo bar'],
    ['a run of mixed whitespace', '/work/foo \t\n bar', 'foo bar'],
    ['a line separator', '/work/foo\u2028bar', 'foo bar'],
    ['leading and trailing whitespace', '/work/  foo  ', 'foo'],
    ['an escape sequence', '/work/foo\x1b[31mbar', 'foo[31mbar'],
    ['a C1 control', '/work/foo\x9b31mbar', 'foo31mbar'],
    ['only whitespace', '/work/ \t ', '?'],
  ];
  for (const [what, cwd, expected] of labels) {
    it(`renders a label with ${what} as one line`, () => {
      assert.equal(promptRow(prompt('x', cwd)).project, expected);
      assert.equal(expected, singleLine(expected), 'the expectation is singleLine output');
      for (const width of [MIN_LAYOUT_WIDTH, 80, 200]) {
        for (const row of rows([prompt(TEXT, cwd)], width)) {
          assert.ok(visibleWidth(row) <= width, `width ${width}: the row is ${visibleWidth(row)} cells wide`);
          assert.ok(row.includes(TEXT.slice(0, MIN_PROMPT_CELLS)), `width ${width}: ${JSON.stringify(row)}`);
          assert.doesNotMatch(
            row.replaceAll('\x1b[0m', ''),
            /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/,
            `width ${width}: ${JSON.stringify(row)}`,
          );
        }
      }
      const [wide] = rows([prompt(TEXT, cwd)], 200);
      if (expected !== '?') assert.ok(wide.includes(`${expected}  ${TEXT}`), JSON.stringify(wide));
    });
  }
});

describe('prompt picker partial notice', () => {
  const FULL_NOTICE = ' · partial: history limit reached';
  const COMPACT_NOTICE = ' · partial';
  const title = (width: number, loading = false) => {
    const picker = createPromptPicker({
      prompts: [prompt('x', '/work/a')],
      loading,
      partial: true,
      query: '',
      tui: { requestRender: () => {} },
      theme: plainTheme,
      keybindings,
      done: () => {},
    });
    return picker.render(width)[0].replaceAll('\x1b[0m', '');
  };
  const fullWidth = visibleWidth(`Search prompts (1/1)${FULL_NOTICE}`);

  it('keeps the notice visible in the title at every width', () => {
    for (const width of [8, 9, 10, 12, 16, 24, 28, 40, fullWidth - 1, fullWidth, 80, 200]) {
      for (const loading of [false, true]) {
        const shown = title(width, loading);
        assert.ok(visibleWidth(shown) <= width, `width ${width}: the title is ${visibleWidth(shown)} cells wide`);
        assert.ok(shown.includes('partial'), `width ${width}: ${JSON.stringify(shown)}`);
      }
    }
  });

  it('shows the full notice when it fits and the compact one otherwise', () => {
    for (const width of [fullWidth, 80, 200])
      assert.ok(title(width).endsWith(FULL_NOTICE), `width ${width}: ${JSON.stringify(title(width))}`);
    for (const width of [10, 12, 16, 24, 28, 40, fullWidth - 1]) {
      assert.ok(title(width).endsWith(COMPACT_NOTICE), `width ${width}: ${JSON.stringify(title(width))}`);
    }
  });
});
