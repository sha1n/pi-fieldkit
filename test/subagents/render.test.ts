import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { renderAgentCallText, renderAgentResultText } = await import('../../extensions/subagents/ui/render.ts');

const HINT = 'alt+a to open the viewer';
const NOW = 1_000_000;

function details(overrides: Partial<AgentToolDetails> = {}): AgentToolDetails {
  return {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'running',
    background: false,
    usage: { input: 31_000, output: 2_000, cacheRead: 0, cacheWrite: 0, cost: 0.21 },
    turns: 2,
    model: 'stub/model',
    sessionFile: '/sessions/7f3a9c.jsonl',
    startedAt: NOW - 48_000,
    endedAt: undefined,
    activity: [],
    toolCalls: 0,
    ...overrides,
  };
}

const LONG_RESULT = Array.from({ length: 20 }, (_, i) => `result line ${i + 1}`).join('\n');

function result(input: { details?: AgentToolDetails; text?: string; isPartial?: boolean; expanded?: boolean }): string {
  return renderAgentResultText(
    {
      details: input.details,
      text: input.text ?? '',
      isPartial: input.isPartial ?? false,
      expanded: input.expanded ?? false,
      viewerHint: HINT,
      now: NOW,
    },
    plainTheme,
  );
}

describe('tool row call', () => {
  it('shows the tool, the agent type, and the description', () => {
    assert.equal(
      renderAgentCallText({ description: 'Find auth code', subagent_type: 'explore' }, plainTheme),
      'Agent explore · Find auth code',
    );
  });

  it('marks a background call', () => {
    assert.equal(
      renderAgentCallText({ description: 'Find auth code', subagent_type: 'explore', run_in_background: true }, plainTheme),
      'Agent explore · Find auth code · background',
    );
  });

  it('shows general-purpose when no type is given', () => {
    assert.equal(renderAgentCallText({ description: 'Do it' }, plainTheme), 'Agent general-purpose · Do it');
  });

  it('renders partial arguments while they stream', () => {
    assert.doesNotThrow(() => renderAgentCallText({}, plainTheme));
    assert.match(renderAgentCallText({}, plainTheme), /^Agent\b/);
  });
});

describe('tool row result while running', () => {
  it('shows the last three activity lines and the progress line', () => {
    const text = result({
      isPartial: true,
      details: details({
        activity: ['read a.ts', 'read b.ts', '$ npm test', 'grep /auth/ in src'],
        toolCalls: 12,
      }),
    });
    const lines = text.split('\n');
    assert.ok(!text.includes('read a.ts'), 'only the last three activity lines');
    const b = lines.findIndex((line) => line.includes('read b.ts'));
    const npm = lines.findIndex((line) => line.includes('$ npm test'));
    const grep = lines.findIndex((line) => line.includes('grep /auth/ in src'));
    const progress = lines.findIndex((line) => line.includes('12 tool calls · 48s · ↑31k ↓2.0k'));
    assert.ok(b >= 0 && npm > b && grep > npm, 'activity lines in order');
    assert.ok(progress > grep, 'progress line after the activity');
    assert.ok(text.includes(HINT));
  });

  it('shows the progress line before any activity', () => {
    const text = result({
      isPartial: true,
      details: details({ toolCalls: 0, usage: { input: 500, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0 } }),
    });
    assert.ok(text.includes('0 tool calls · 48s · ↑500 ↓20'), text);
    assert.ok(text.includes(HINT));
  });

  it('does not throw before the first update carries details', () => {
    let text = '';
    assert.doesNotThrow(() => {
      text = result({ isPartial: true });
    });
    assert.ok(text.includes(HINT));
  });
});

describe('tool row result when finished', () => {
  it('completed, collapsed: status icon, the first lines of the result, usage', () => {
    const text = result({
      text: LONG_RESULT,
      details: details({ status: 'completed', endedAt: NOW }),
    });
    assert.ok(text.includes('✓'));
    assert.ok(text.includes('result line 1'));
    assert.ok(!text.includes('result line 20'), 'collapsed shows only the first lines');
    assert.ok(text.includes('2 turns'));
    assert.ok(text.includes(HINT));
  });

  it('completed, expanded: the full result', () => {
    const text = result({
      text: LONG_RESULT,
      expanded: true,
      details: details({ status: 'completed', endedAt: NOW }),
    });
    for (let i = 1; i <= 20; i++) assert.ok(text.includes(`result line ${i}`), `line ${i}`);
    assert.ok(text.includes(HINT));
  });

  for (const status of ['failed', 'stopped', 'interrupted'] as const) {
    it(`${status}: shows the status, not the success icon`, () => {
      const text = result({
        text: `Agent ${status}.\n\nLast assistant text:\npartial work`,
        details: details({ status, endedAt: NOW }),
      });
      assert.ok(text.includes(status), text);
      assert.ok(!text.includes('✓'));
      assert.ok(text.includes(HINT));
    });
  }

  it('a run started in the background says so', () => {
    const text = result({
      text: 'Started agent 7f3a9c (explore) in the background. A notification will arrive when it finishes; do not wait or poll.',
      details: details({ background: true, status: 'running' }),
    });
    assert.match(text, /background/);
    assert.ok(text.includes(HINT));
  });

  it('a queued run started in the background says so', () => {
    const text = result({
      text: 'Started agent 7f3a9c (explore) in the background.',
      details: details({ background: true, status: 'queued', startedAt: undefined }),
    });
    assert.match(text, /background/);
    assert.ok(text.includes(HINT));
  });

  it('an error result without details still renders its text', () => {
    const text = result({ text: 'Unknown subagent_type "missing". Available types: general-purpose, explore' });
    assert.ok(text.includes('Unknown subagent_type'));
  });
});
