import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { initTheme } from '@earendil-works/pi-coding-agent';
import { getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { formatRunResult, type RunSummary } from '../../extensions/subagents/output.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { createSubagentTools, type AgentToolDetails } from '../../extensions/subagents/tools.ts';
import { stub } from '../helpers/stub.ts';

// SendMessage and TaskStop return the same framed foreground result as Agent (`formatRunResult`). Their tool rows,
// drawn through each registered tool's renderResult and pi's components, show the subagent's text as written, as the
// Agent row does: without the line naming the run, without the `<result>` markers and without XML escapes, and with
// hyperlinks only to targets `hyperlink` in lib/terminal.ts allows.
initTheme('dark');

const originalCapabilities = getCapabilities();
afterEach(() => setCapabilities(originalCapabilities));

const SGR = /\x1b\[[0-9;]*m/g;
const OSC8_OPEN = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)/g;
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type RenderResult = (
  result: unknown,
  options: { expanded: boolean; isPartial: boolean },
  theme: unknown,
  context: unknown,
) => { render(width: number): string[] };

const tools = createSubagentTools({
  registry: stub<Registry>('registry'),
  definitions: () => [],
  settings: () => DEFAULT_SETTINGS,
  foregroundOnly: () => false,
});

function rendererOf(tool: 'agent' | 'sendMessage' | 'taskStop'): RenderResult {
  const renderResult = (tools[tool] as unknown as { renderResult?: RenderResult }).renderResult;
  assert.equal(typeof renderResult, 'function', `${tool} has a renderResult`);
  return renderResult!;
}

function details(overrides: Partial<AgentToolDetails> = {}): AgentToolDetails {
  return {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    background: false,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: undefined,
    sessionFile: undefined,
    startedAt: 0,
    endedAt: 1,
    ...overrides,
  };
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    turns: 1,
    tokens: 2,
    cost: 0,
    finalText: 'answer',
    sessionFile: '',
    ...overrides,
  };
}

/** The tool row as the terminal receives it, with pi's styling removed and links kept. */
function draw(tool: 'agent' | 'sendMessage' | 'taskStop', text: string, d: AgentToolDetails | undefined, expanded: boolean): string {
  setCapabilities({ images: null, trueColor: true, hyperlinks: true });
  const component = rendererOf(tool)({ content: [{ type: 'text', text }], details: d }, { expanded, isPartial: false }, plainTheme, {
    args: {},
    state: {},
  });
  return component.render(200).join('\n').replace(SGR, '');
}

const linkTargets = (drawn: string) => [...drawn.matchAll(OSC8_OPEN)].map((m) => m[1]!).filter((t) => t !== '');

const ANSWER = 'a < b && c > d';
const MODES = [
  ['collapsed', false],
  ['expanded', true],
] as const;

function assertUnframed(drawn: string): void {
  assert.ok(drawn.includes(ANSWER), `the answer is shown as written: ${JSON.stringify(drawn)}`);
  assert.ok(!drawn.includes('Result of agent'), `the line naming the run is not shown: ${JSON.stringify(drawn)}`);
  assert.ok(!drawn.includes('<result>') && !drawn.includes('</result>'), `the frame markers are not shown: ${JSON.stringify(drawn)}`);
  assert.ok(!/&(?:amp|lt|gt);/.test(drawn), `no XML escape is shown: ${JSON.stringify(drawn)}`);
}

describe('SendMessage result row', () => {
  for (const [mode, expanded] of MODES) {
    it(`${mode}, shows a resumed run's answer as written`, () => {
      assertUnframed(draw('sendMessage', formatRunResult(summary({ finalText: ANSWER })).text, details(), expanded));
    });

    it(`${mode}, shows a failed resumed run's reason as written`, () => {
      const text = formatRunResult(summary({ status: 'failed', finalText: 'partial', reason: ANSWER })).text;
      const drawn = draw('sendMessage', text, details({ status: 'failed' }), expanded);
      assertUnframed(drawn);
    });

    it(`${mode}, shows the acknowledgement of a message sent to a running agent`, () => {
      const text = 'Message sent to agent 7f3a9c (explore); it will read it before its next step.';
      const drawn = draw('sendMessage', text, details({ status: 'running', endedAt: undefined, activity: [], toolCalls: 0 }), expanded);
      assert.ok(drawn.includes('Message sent to agent 7f3a9c'), JSON.stringify(drawn));
    });

    it(`${mode}, shows an error without details`, () => {
      const drawn = draw('sendMessage', 'Unknown agent_id "ffffff".', undefined, expanded);
      assert.ok(drawn.includes('Unknown agent_id'), JSON.stringify(drawn));
    });

    it(`${mode}, draws no hyperlink to a disallowed target and keeps an https: one`, () => {
      const markdown = '[bad](file:///etc/passwd) [js](JavaScript:alert(1)) <file:///etc/hosts> [ok](https://example.com/x)';
      const drawn = draw('sendMessage', formatRunResult(summary({ finalText: markdown })).text, details(), expanded);
      for (const target of linkTargets(drawn)) assert.equal(target, 'https://example.com/x', `a hyperlink to ${JSON.stringify(target)}`);
      assert.ok(drawn.includes('bad') && drawn.includes('js'), 'the labels stay visible');
      if (expanded) assert.deepEqual([...new Set(linkTargets(drawn))], ['https://example.com/x'], 'Markdown keeps the https: link');
    });
  }
});

describe('TaskStop result row', () => {
  const stopped = (headline: string) =>
    formatRunResult(summary({ status: 'stopped', finalText: 'partial', reason: ANSWER }), { headline }).text;

  for (const [mode, expanded] of MODES) {
    it(`${mode}, keeps the status headline and shows the framed text as written`, () => {
      const drawn = draw('taskStop', stopped('Agent 7f3a9c is stopped.'), details({ status: 'stopped' }), expanded);
      assert.ok(drawn.includes('Agent 7f3a9c is stopped.'), JSON.stringify(drawn));
      assertUnframed(drawn);
    });

    it(`${mode}, keeps the headline of a run that had already ended`, () => {
      const drawn = draw('taskStop', stopped('Agent 7f3a9c had already ended: stopped.'), details({ status: 'stopped' }), expanded);
      assert.ok(drawn.includes('Agent 7f3a9c had already ended: stopped.'), JSON.stringify(drawn));
      assertUnframed(drawn);
    });

    it(`${mode}, shows the notice that another call reports the result`, () => {
      const drawn = draw('taskStop', 'Agent 7f3a9c is stopped. Another call reports its result.', details({ status: 'stopped' }), expanded);
      assert.ok(drawn.includes('Another call reports its result.'), JSON.stringify(drawn));
    });

    it(`${mode}, draws no hyperlink to a disallowed target`, () => {
      const text = formatRunResult(summary({ status: 'stopped', finalText: 'partial', reason: '[bad](file:///etc/passwd)' }), {
        headline: 'Agent 7f3a9c is stopped.',
      }).text;
      const drawn = draw('taskStop', text, details({ status: 'stopped' }), expanded);
      assert.deepEqual(linkTargets(drawn), []);
      assert.ok(drawn.includes('bad'));
    });
  }
});

// The frame opening is searched for only near the start of the result; the longest line naming the run, after the
// longest headline, must still fall within that search.
describe('result rows unframe the longest attribution and headline', () => {
  const LONGEST_ID = 'A'.repeat(64);
  const LONG_TYPE = 'x'.repeat(4096);
  const long = (overrides: Partial<RunSummary>) => summary({ agentId: LONGEST_ID, type: LONG_TYPE, finalText: ANSWER, ...overrides });
  const d = (status: AgentToolDetails['status']) => details({ agentId: LONGEST_ID, type: 'x'.repeat(64), status });

  for (const [mode, expanded] of MODES) {
    it(`${mode}, the Agent row`, () => {
      assertUnframed(draw('agent', formatRunResult(long({})).text, d('completed'), expanded));
    });

    it(`${mode}, the SendMessage row`, () => {
      assertUnframed(draw('sendMessage', formatRunResult(long({})).text, d('completed'), expanded));
    });

    it(`${mode}, the TaskStop row with the longest headline`, () => {
      const headline = `Agent ${LONGEST_ID} had already ended: interrupted.`;
      const text = formatRunResult(long({ status: 'interrupted', finalText: 'partial', reason: ANSWER }), { headline }).text;
      const drawn = draw('taskStop', text, d('interrupted'), expanded);
      assert.ok(drawn.includes(headline));
      assertUnframed(drawn);
    });
  }
});
