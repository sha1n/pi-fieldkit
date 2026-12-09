import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { buildSessionContext, initTheme, parseSessionEntries } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities, TuiMainScreen } from '@earendil-works/pi-tui';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import { formatRunResult, type RunSummary } from '../../extensions/subagents/output.ts';
import { renderAgentResult, renderAgentResultText } from '../../extensions/subagents/ui/render.ts';
import { createTranscriptViewer, VIEWER_OVERLAY_OPTIONS } from '../../extensions/subagents/ui/viewer.ts';
import { fakeRegistry, NOW, runView } from './fixtures/run-views.ts';

// Pi's Markdown component hands every link target to its OSC 8 helper whatever the scheme
// (pi-tui dist/components/markdown.js, `case "link"`: `hyperlink(styledLink, token.href)`; dist/terminal-image.js
// `hyperlink` checks only the length). Child and transcript Markdown is untrusted, so this package draws it with the
// policy of `hyperlink` in lib/terminal.ts: a target is linked only when it parses as an `https:` URL without
// control characters; any other link is drawn as its label, with no OSC 8 sequence.
initTheme('dark');

const originalCapabilities = getCapabilities();
afterEach(() => setCapabilities(originalCapabilities));
const HYPERLINKS = { images: null, trueColor: true, hyperlinks: true } as const;

const OSC8_OPEN = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)/g;
const SGR = /\x1b\[[0-9;]*m/g;

/** The non-empty OSC 8 targets in `text`; an empty target only closes a link. */
function linkTargets(text: string): string[] {
  return [...text.matchAll(OSC8_OPEN)].map((m) => m[1]!).filter((target) => target !== '');
}

function visible(text: string): string {
  return text
    .replace(OSC8_OPEN, '')
    .replace(/\x1b\\/g, '')
    .replace(SGR, '');
}

/** Disallowed links as [name, Markdown source, text that stays visible]. */
const DISALLOWED: [string, string, string][] = [
  ['file:', '[LBL](file:///etc/passwd)', 'LBL'],
  ['FILE: (case variant)', '[LBL](FILE:///etc/passwd)', 'LBL'],
  ['javascript:', '[LBL](javascript:alert(1))', 'LBL'],
  ['JavaScript: (case variant)', '[LBL](JavaScript:alert(1))', 'LBL'],
  ['data:', '[LBL](data:text/html,hi)', 'LBL'],
  ['a custom scheme', '[LBL](vscode://file/etc/passwd)', 'LBL'],
  ['http:', '[LBL](http://example.com/)', 'LBL'],
  ['mailto:', '[LBL](mailto:someone@example.com)', 'LBL'],
  ['leading whitespace', '[LBL]( file:///etc/passwd)', 'LBL'],
  ['a leading tab in an angle target', '[LBL](<\tfile:///etc/passwd>)', 'LBL'],
  ['a relative path', '[LBL](/etc/passwd)', 'LBL'],
  ['a percent-encoded scheme', '[LBL](%66ile:///etc/passwd)', 'LBL'],
  ['an autolink', '<file:///etc/passwd>', 'file:///etc/passwd'],
  ['a reference-style link', '[LBL][ref]\n\n[ref]: file:///etc/passwd', 'LBL'],
  ['a bare www. URL (linked as http:)', 'see www.example.com here', 'www.example.com'],
  ['a bare http: URL', 'see http://example.com/bare here', 'http://example.com/bare'],
  ['a bare e-mail address (linked as mailto:)', 'mail someone@example.com', 'someone@example.com'],
];

/** Allowed links as [name, Markdown source, expected targets]. */
const ALLOWED: [string, string, string[]][] = [
  ['an https: link', '[LBL](https://example.com/x)', ['https://example.com/x']],
  ['a bare https: URL', 'see https://example.com/y here', ['https://example.com/y']],
  ['an https: link next to a file: link', '[ok](https://example.com/z) and [bad](file:///etc/passwd)', ['https://example.com/z']],
];

const SESSION = '/home/u/.pi/agent/sessions/x/subagents/2026-01-01T00-00-00_7f3a9c.jsonl';

function details(): AgentToolDetails {
  return {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    background: false,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: 'stub/model',
    sessionFile: SESSION,
    startedAt: NOW - 1_000,
    endedAt: NOW,
    activity: [],
    toolCalls: 0,
  } as AgentToolDetails;
}

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

/** The model-facing text of a completed foreground run whose answer is `finalText`. */
function resultText(finalText: string): string {
  const summary: RunSummary = {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    turns: 1,
    tokens: 2,
    cost: 0,
    finalText,
    sessionFile: SESSION,
  };
  return formatRunResult(summary).text;
}

/** The expanded tool row of a foreground result whose answer is `markdown`, as pi would draw it. */
function drawToolRow(markdown: string): string {
  setCapabilities(HYPERLINKS);
  const input = { details: details(), text: resultText(markdown), isPartial: false, expanded: true, viewerHint: 'hint', now: NOW };
  return renderAgentResult(input, plainTheme as Parameters<typeof renderAgentResult>[1])
    .render(200)
    .join('\n');
}

// The model-facing result escapes the answer inside its frame; the tool row shows the answer as the child wrote it.
describe('Agent tool row shows a framed answer unescaped', () => {
  const ANSWER = 'a < b && c > d';

  it('expanded, the answer is drawn without XML escapes', () => {
    const drawn = visible(drawToolRow(ANSWER));
    assert.ok(drawn.includes(ANSWER), drawn);
    assert.ok(!/&(?:amp|lt|gt);/.test(drawn), drawn);
  });

  it('collapsed, the preview shows the answer without XML escapes, decoding an escape once', () => {
    const input = {
      details: details(),
      text: resultText(`${ANSWER}\n&lt;kept&gt;`),
      isPartial: false,
      expanded: false,
      viewerHint: 'hint',
      now: NOW,
    };
    const drawn = renderAgentResultText(input, plainTheme as Parameters<typeof renderAgentResultText>[1]);
    assert.ok(drawn.includes(ANSWER), drawn);
    assert.ok(drawn.includes('&lt;kept&gt;'), `an escape the child wrote is kept: ${drawn}`);
    assert.ok(!drawn.includes('&amp;'), drawn);
  });
});

/** Opens the transcript viewer as an overlay of pi's TUI on a recording terminal and returns all it wrote and its rows. */
async function drawViewer(messages: object[]): Promise<string> {
  setCapabilities(HYPERLINKS);
  const writes: string[] = [];
  const terminal = {
    start() {},
    stop() {},
    async drainInput() {},
    write: (data: string) => void writes.push(data),
    columns: 200,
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
  Object.assign(run.transcript, { messages });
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
    tui.requestRender(true);
    await new Promise((resolve) => setImmediate(resolve));
    return [writes.join(''), ...viewer.render(terminal.columns)].join('\n');
  } finally {
    tui.stop();
  }
}

const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });
const user = (text: string) => ({ role: 'user', content: text });

const surfaces: [string, (markdown: string) => Promise<string> | string][] = [
  ['the expanded Agent tool row', drawToolRow],
  ['a transcript assistant message', (markdown) => drawViewer([user('go'), assistant(markdown)])],
  ['a transcript user message', (markdown) => drawViewer([user(markdown), assistant('done')])],
];

for (const [surface, draw] of surfaces) {
  describe(`Markdown link policy: ${surface}`, () => {
    for (const [name, markdown, label] of DISALLOWED) {
      it(`draws ${name} as text without a hyperlink`, async () => {
        const drawn = await draw(markdown);
        assert.deepEqual(linkTargets(drawn), [], `hyperlink targets drawn for ${JSON.stringify(markdown)}`);
        assert.ok(visible(drawn).includes(label), `the label ${JSON.stringify(label)} stays visible`);
      });
    }

    for (const [name, markdown, targets] of ALLOWED) {
      it(`keeps ${name} as a hyperlink`, async () => {
        const drawn = await draw(markdown);
        assert.deepEqual([...new Set(linkTargets(drawn))], targets);
      });
    }
  });
}
