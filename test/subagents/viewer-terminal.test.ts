import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { buildSessionContext, initTheme, parseSessionEntries } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities, type TerminalCapabilities, TuiMainScreen } from '@earendil-works/pi-tui';
import { createTranscriptViewer, VIEWER_OVERLAY_OPTIONS } from '../../extensions/subagents/ui/viewer.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';

// Unlike the stubbed viewer suites, these draw a transcript through pi's own tool renderers, TUI and overlay
// composition, so a control sequence pi passes through is seen as the terminal would receive it.
initTheme('dark');

const originalCapabilities = getCapabilities();
afterEach(() => setCapabilities(originalCapabilities));

const NO_IMAGES: TerminalCapabilities = { images: null, trueColor: true, hyperlinks: false };

interface Drawn {
  /** Everything the TUI wrote to the terminal. */
  frame: string;
  /** The viewer's own rows, as handed to the overlay. */
  rows: readonly string[];
}

/** Opens the viewer as an overlay of pi's TUI on a recording terminal and returns what was drawn. */
async function draw(transcript: object, capabilities: TerminalCapabilities): Promise<Drawn> {
  setCapabilities(capabilities);
  const writes: string[] = [];
  const terminal = {
    start() {},
    stop() {},
    async drainInput() {},
    write: (data: string) => void writes.push(data),
    columns: 120,
    rows: 40,
    kittyProtocolActive: false,
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  };
  const tui = new TuiMainScreen(terminal);
  const run = runView();
  Object.assign(run.transcript, transcript);
  const registry = fakeRegistry([run]);
  tui.start();
  try {
    const viewer = createTranscriptViewer({
      registry: { ...registry, get: (id: string) => registry.list().find((r) => r.agentId === id) },
      agentId: run.agentId,
      tui,
      theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      keybindings: { matches: () => false },
      cwd: '/work/project',
      openedFromPanel: false,
      now: () => NOW,
      session: { parseSessionEntries, buildSessionContext },
      done() {},
    } as unknown as Parameters<typeof createTranscriptViewer>[0]);
    tui.showOverlay(viewer, VIEWER_OVERLAY_OPTIONS.overlayOptions);
    // A forced render draws the whole frame on the next tick, before the immediate callback runs.
    tui.requestRender(true);
    await new Promise((resolve) => setImmediate(resolve));
    return { frame: writes.join(''), rows: viewer.render(terminal.columns) };
  } finally {
    tui.stop();
  }
}

const call = (id: string, name: string, args: object) => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name, arguments: args }],
  stopReason: 'toolUse',
});
const toolResult = (id: string, name: string, content: object[], isError: boolean) => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: name,
  content,
  isError,
});

describe('viewer sanitizes native tool results before pi renders them', () => {
  // Benign markers: pi's theme, TUI and overlay never write these themselves.
  const HOSTILE = 'denied \x1b[5mBLINK\x1b]0;TITLE\x07 \x1b]52;c;SGVsbG8=\x07so\x0esi\x0fbs\x08 end\r\nsecond line';
  const MARKERS: [string, string][] = [
    ['SGR blink', '\x1b[5m'],
    ['OSC title', '\x1b]0;'],
    ['OSC 52', '\x1b]52;'],
    ['SO', '\x0e'],
    ['SI', '\x0f'],
    ['BS', '\x08'],
  ];

  function assertNoMarkers(drawn: Drawn, label: string): void {
    for (const [name, marker] of MARKERS) {
      assert.ok(!drawn.frame.includes(marker), `${label}: the composed frame carries the ${name} from the result`);
      for (const row of drawn.rows) assert.ok(!row.includes(marker), `${label}: a viewer row carries the ${name}: ${JSON.stringify(row)}`);
    }
    assert.match(drawn.frame, /BLINK/, `${label}: the visible text is kept`);
    assert.match(drawn.frame, /second line/, `${label}: the next line is kept`);
  }

  it('viewer sanitizes native write errors before overlay rendering', async () => {
    const drawn = await draw(
      {
        messages: [
          call('c-write', 'write', { path: 'notes.txt', content: 'x' }),
          toolResult('c-write', 'write', [{ type: 'text', text: HOSTILE }], true),
        ],
      },
      NO_IMAGES,
    );
    assertNoMarkers(drawn, 'write error');
  });

  it('sanitizes native edit errors before overlay rendering', async () => {
    const drawn = await draw(
      {
        messages: [
          call('c-edit', 'edit', { path: 'f.ts', edits: [{ oldText: 'a', newText: 'b' }] }),
          toolResult('c-edit', 'edit', [{ type: 'text', text: HOSTILE }], true),
        ],
      },
      NO_IMAGES,
    );
    assertNoMarkers(drawn, 'edit error');
  });

  it('sanitizes a write error held only in the live tool state', async () => {
    const state = {
      toolCallId: 'c-live',
      toolName: 'write',
      args: { path: 'notes.txt', content: 'x' },
      status: 'done',
      isError: true,
      result: { content: [{ type: 'text', text: HOSTILE }] },
    };
    const drawn = await draw({ messages: [call('c-live', 'write', state.args)], tools: new Map([['c-live', state]]) }, NO_IMAGES);
    assertNoMarkers(drawn, 'live write error');
    assert.equal(state.result.content[0]!.text, HOSTILE, 'the tool state is not mutated');
  });
});

describe('viewer never draws terminal graphics from transcript images', () => {
  // Image data that closes both graphics framings early and then writes its own SGR.
  const MALFORMED = 'iVBORw0KGgo\x1b\\\x07\x1b[5mMARK';
  const GRAPHICS: [string, string][] = [
    ['Kitty graphics', '\x1b_G'],
    ['iTerm2 inline image', '\x1b]1337;File='],
  ];

  // Pi's collapsed read result draws no text, so only the generic renderer of a custom tool shows the label.
  const imageTools: [string, object, boolean][] = [
    ['read', { path: 'shot.png' }, false],
    ['screenshot', { target: 'page' }, true],
  ];

  for (const images of ['kitty', 'iterm2'] as const) {
    for (const [name, args, labelled] of imageTools) {
      it(`viewer never emits graphics from untrusted tool results (${images}, ${name})`, async () => {
        const drawn = await draw(
          {
            messages: [
              call('c-img', name, args),
              toolResult('c-img', name, [{ type: 'image', data: MALFORMED, mimeType: 'image/png' }], false),
            ],
          },
          { images, trueColor: true, hyperlinks: false },
        );
        for (const [label, prefix] of GRAPHICS) assert.ok(!drawn.frame.includes(prefix), `the frame carries a ${label} sequence`);
        assert.ok(!drawn.frame.includes('\x1b[5m'), 'the frame carries the SGR from the image data');
        assert.ok(!drawn.frame.includes('MARK'), 'the frame carries the image data');
        if (labelled) assert.match(drawn.frame, /image\/png/, 'a text label stands in for the image');
      });
    }
  }
});

describe('viewer draws transcript tool paths as plain labels', () => {
  const OSC8_WITH_TARGET = /\x1b\]8;[^;\x07\x1b]*;[^\x07\x1b]/;
  const pathCalls: [string, object][] = [
    ['read', { path: 'src/secret.ts' }],
    ['edit', { path: 'src/secret.ts', edits: [{ oldText: 'a', newText: 'b' }] }],
    ['write', { path: 'src/secret.ts', content: 'x' }],
    ['ls', { path: 'src/secret.ts' }],
  ];

  for (const [name, args] of pathCalls) {
    it(`draws no hyperlink for a ${name} path from a transcript`, async () => {
      const drawn = await draw(
        {
          messages: [call(`c-${name}`, name, args), toolResult(`c-${name}`, name, [{ type: 'text', text: 'ok' }], false)],
        },
        { images: null, trueColor: true, hyperlinks: true },
      );
      for (const row of drawn.rows) assert.ok(!row.includes('\x1b]8;'), `a viewer row carries a hyperlink: ${JSON.stringify(row)}`);
      assert.doesNotMatch(drawn.frame, OSC8_WITH_TARGET, 'the frame opens a hyperlink');
      assert.match(drawn.frame, /secret\.ts/, 'the path is still shown');
    });
  }
});

describe('viewer keeps styled tool output readable', () => {
  // Ordinary tool output: a colored word and a title escape, both removed whole, as pi itself does.
  const STYLED = '\x1b[31mhello\x1b[0m world \x1b[1;38;5;208mbright\x1b[22;39m \x1b]0;SECRET-TITLE\x07and \x1b]2;OTHER-TITLE\x1b\\done';
  // A sequence body left behind once its ESC is gone; pi's own styling keeps its ESC, so the lookbehind skips it.
  const REMNANT = /(?<!\x1b)\[[0-9;]*m|(?<!\x1b)\][02];/;
  const SGR_OR_OSC = /\x1b\[[0-9;]*m|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
  const cases: [string, string, object, boolean][] = [
    ['a custom tool result', 'mcp__server__styled', { query: 'q' }, false],
    ['a bash result', 'bash', { command: 'ls --color' }, false],
    ['a write error', 'write', { path: 'notes.txt', content: 'x' }, true],
  ];

  for (const [label, name, args, isError] of cases) {
    it(`draws ${label} with ANSI styling as its plain text`, async () => {
      const drawn = await draw(
        { messages: [call('c-styled', name, args), toolResult('c-styled', name, [{ type: 'text', text: STYLED }], isError)] },
        NO_IMAGES,
      );
      for (const [where, text] of [['frame', drawn.frame], ...drawn.rows.map((row) => ['row', row])] as [string, string][]) {
        const remnant = REMNANT.exec(text);
        assert.equal(remnant, null, `a ${where} shows the remnant of an escape sequence: ${JSON.stringify(remnant?.[0])}`);
        assert.ok(!text.includes('SECRET-TITLE') && !text.includes('OTHER-TITLE'), `a ${where} shows an OSC payload`);
      }
      const visible = drawn.rows.map((row) => row.replace(SGR_OR_OSC, '')).join('\n');
      assert.match(visible, /hello world bright and done/, 'the styled words are drawn as text');
    });

    // Output such as `tput sgr0` resets the charset as well as the color; pi 1.8.0 drew this as "red plain".
    it(`draws ${label} with a charset reset as its plain text`, async () => {
      const text = '\x1b[31mred\x1b(B\x1b[m plain \x1b7saved\x1b8 \x1b=keypad\x1b> end';
      const drawn = await draw(
        { messages: [call('c-charset', name, args), toolResult('c-charset', name, [{ type: 'text', text }], isError)] },
        NO_IMAGES,
      );
      for (const [where, shown] of [['frame', drawn.frame], ...drawn.rows.map((row) => ['row', row])] as [string, string][]) {
        const remnant = /(?<!\x1b)\(B|(?<![\x1b\d])[78]saved|saved[78]|(?<!\x1b)[=>](?:keypad| end)/.exec(shown);
        assert.equal(remnant, null, `a ${where} shows the remnant of an escape sequence: ${JSON.stringify(remnant?.[0])}`);
      }
      const visible = drawn.rows.map((row) => row.replace(SGR_OR_OSC, '')).join('\n');
      assert.match(visible, /red plain saved keypad end/, 'the text around the escapes is drawn as is');
    });
  }
});
