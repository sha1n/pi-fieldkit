import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { DEFAULT_SETTINGS, readSettings, type SubagentsSettings } from '../../extensions/subagents/settings.ts';
import { createSubagentTools } from '../../extensions/subagents/tools.ts';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { stub } from '../helpers/stub.ts';

// Unlike the stubbed tool suites, these draw Agent results through pi's own rawKeyHint, theme and components, so a
// control sequence in the panel shortcut is seen as the terminal would receive it.
initTheme('dark');

const HOSTILE_SHORTCUTS = [
  'alt+a\x1b]52;c;SGVsbG8=\x07',
  'alt+\x1b]8;;https://example.com\x07a\x1b]8;;\x07',
  'alt+a\x1b[2J\x1b[H',
  'alt+a\x9b2J',
  'alt+a\x9d0;title\x9c',
  'alt+a\x07\r\b',
];
// pi's theme styles with SGR sequences; anything else that is a control came from the shortcut.
const SGR = /\x1b\[[0-9;]*m/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

const printable = (text: string) =>
  JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const details = (status: AgentToolDetails['status']): AgentToolDetails => ({
  agentId: 'a1',
  type: 'explore',
  description: 'Find auth code',
  status,
  background: false,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
  turns: 1,
  model: undefined,
  sessionFile: undefined,
  startedAt: 0,
  endedAt: 1,
  activity: ['$ ls'],
  toolCalls: 1,
});

const RESULTS: Array<[string, { details: AgentToolDetails | undefined; text: string }, { expanded: boolean; isPartial: boolean }]> = [
  ['running', { details: details('running'), text: '' }, { expanded: false, isPartial: true }],
  ['collapsed completed', { details: details('completed'), text: 'done' }, { expanded: false, isPartial: false }],
  ['expanded completed', { details: details('completed'), text: 'done' }, { expanded: true, isPartial: false }],
  ['collapsed failed', { details: details('failed'), text: 'boom' }, { expanded: false, isPartial: false }],
  ['error without details', { details: undefined, text: 'boom' }, { expanded: false, isPartial: false }],
];

// The extension styles with the theme pi passes; pi's rawKeyHint styles with pi's global theme, set by initTheme.
const sgrTheme = {
  fg: (_color: string, text: string) => `\x1b[38;5;2m${text}\x1b[39m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};

type RenderResult = (result: unknown, options: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };

function renderAll(settings: SubagentsSettings): Array<[string, string[]]> {
  const tools = createSubagentTools({
    registry: stub<Registry>('registry'),
    definitions: () => [],
    settings: () => settings,
    foregroundOnly: () => false,
  });
  const renderResult = (tools.agent as unknown as { renderResult: RenderResult }).renderResult;
  return RESULTS.map(([name, result, options]) => [
    name,
    renderResult({ content: [{ type: 'text', text: result.text }], details: result.details }, options, sgrTheme, {
      args: {},
      state: {},
    }).render(200),
  ]);
}

function assertNoShortcutControls(shortcut: string, rendered: Array<[string, string[]]>): void {
  for (const [name, lines] of rendered) {
    assert.ok(lines.length > 0, name);
    for (const line of lines) {
      assert.doesNotMatch(line.replace(SGR, ''), CONTROL, `${name} with shortcut ${printable(shortcut)}: ${printable(line)}`);
    }
  }
}

describe('Agent results draw no controls from the panel shortcut', () => {
  it('draws the viewer hint of a valid shortcut', () => {
    const rendered = renderAll({ ...DEFAULT_SETTINGS, shortcut: 'alt+a' });
    for (const [name, lines] of rendered) {
      assert.ok(
        lines.some((line) => line.replace(SGR, '').includes('to open the viewer')),
        name,
      );
    }
  });

  it('drops the controls of a shortcut that reaches the renderer unvalidated', () => {
    for (const shortcut of HOSTILE_SHORTCUTS) assertNoShortcutControls(shortcut, renderAll({ ...DEFAULT_SETTINGS, shortcut }));
  });

  it('draws the default shortcut for a shortcut read from settings with controls', () => {
    for (const shortcut of HOSTILE_SHORTCUTS) {
      const { settings } = readSettings({ subagents: { shortcut } });
      assert.equal(settings.shortcut, DEFAULT_SETTINGS.shortcut, printable(shortcut));
      assertNoShortcutControls(shortcut, renderAll(settings));
    }
  });
});
