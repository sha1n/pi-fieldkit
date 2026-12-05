import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { RunSummary } from '../../extensions/subagents/output.ts';
import type { Registry, RunView, WaitOutcome } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { stub } from '../helpers/stub.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');
const { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } = await import('../../extensions/subagents/output.ts');

const DEFINITIONS: AgentDefinition[] = [
  { name: 'general-purpose', description: 'd', systemPrompt: '', source: 'built-in', background: false },
];

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

function view(overrides: Partial<RunView> = {}): RunView {
  return {
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'Find things',
    background: false,
    state: 'running',
    model: undefined,
    sessionFile: '/tmp/s.jsonl',
    reason: undefined,
    usage: { ...ZERO },
    turns: 1,
    activity: ['read a.ts'],
    startedAt: 1,
    endedAt: undefined,
    contextTokens: undefined,
    contextWindow: undefined,
    transcript: stub<RunView['transcript']>('transcript', {
      released: false,
      toolCallCount: 2,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }),
    ...overrides,
  };
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'Find things',
    status: 'completed',
    turns: 1,
    tokens: 10,
    cost: 0,
    finalText: 'done',
    sessionFile: '/tmp/s.jsonl',
    ...overrides,
  };
}

/** A registry with one run whose `wait` resolves when `finish` is called; progress is pushed with `push`. */
function fakeRegistry(initial: RunView, outcome: RunSummary) {
  let current = initial;
  const listeners = new Set<(v: RunView) => void>();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const registry = stub<Registry>('registry', {
    start: () => current,
    get: (id: string) => (id === current.agentId ? current : undefined),
    list: () => [current],
    subscribe(listener: (v: RunView) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async wait(): Promise<WaitOutcome> {
      await finished;
      return { kind: 'terminal', summary: outcome, ended: current };
    },
    async stop() {
      current = { ...current, state: 'stopped', endedAt: 2 };
      finish();
      return 'stopped';
    },
    moveToBackground: () => false,
    sendMessage: async () => {},
    restore: () => {},
    shutdown: async () => {},
  });
  return {
    registry,
    push(next: Partial<RunView>) {
      current = { ...current, ...next };
      for (const listener of [...listeners]) listener(current);
    },
    end(next: Partial<RunView>) {
      current = { ...current, ...next };
      finish();
    },
  };
}

function tools(registry: Registry) {
  return createSubagentTools({
    registry,
    definitions: () => DEFINITIONS,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

describe('TaskStop output budget', () => {
  const cases = [
    ['lines', Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join('\n')],
    ['bytes', 'y'.repeat(MAX_OUTPUT_BYTES * 2)],
  ] as const;
  for (const [limit, finalText] of cases) {
    for (const already of [true, false]) {
      it(`keeps the status headline within the ${limit} cap (${already ? 'already ended' : 'stopped now'})`, async () => {
        const fake = fakeRegistry(
          view({ state: already ? 'completed' : 'running' }),
          summary({ status: already ? 'completed' : 'stopped', finalText, reason: already ? undefined : 'stopped' }),
        );
        if (already) fake.end({});
        const result = await tools(fake.registry).taskStop.execute(
          'c1',
          { task_id: 'abc123' },
          undefined,
          undefined,
          stub<ExtensionToolContext>('ctx'),
        );
        const text = textOf(result);
        assert.match(text, /^Agent abc123 /, 'the headline is kept');
        assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_OUTPUT_BYTES, `bytes ${Buffer.byteLength(text, 'utf8')}`);
        assert.ok(text.split('\n').length <= MAX_OUTPUT_LINES, `lines ${text.split('\n').length}`);
      });
    }
  }
});

describe('final Agent details carry no progress fields', () => {
  it('a foreground Agent result has no activity or toolCalls in its details; progress updates may', async () => {
    const fake = fakeRegistry(view(), summary());
    const updates: Array<Record<string, unknown> | undefined> = [];
    const pending = tools(fake.registry).agent.execute(
      'c1',
      { description: 'Find things', prompt: 'p' },
      undefined,
      (partial) => updates.push(partial.details as Record<string, unknown> | undefined),
      stub<ExtensionToolContext>('ctx'),
    );
    fake.push({ activity: ['read a.ts', 'grep b'] });
    fake.end({ state: 'completed', endedAt: 2 });
    const result = await pending;
    assert.ok(updates.length > 0, 'progress was reported');
    const details = result.details;
    assert.ok(details, 'the result has details');
    assert.equal(details.agentId, 'abc123');
    assert.equal('activity' in details, false, `final details: ${Object.keys(details).join(', ')}`);
    assert.equal('toolCalls' in details, false, `final details: ${Object.keys(details).join(', ')}`);
  });

  it('a background Agent result and a TaskStop result have no activity or toolCalls in their details', async () => {
    const fake = fakeRegistry(view({ background: true }), summary());
    const t = tools(fake.registry);
    const started = await t.agent.execute(
      'c1',
      { description: 'Find things', prompt: 'p', run_in_background: true },
      undefined,
      undefined,
      stub<ExtensionToolContext>('ctx'),
    );
    const stopped = await t.taskStop.execute('c2', { task_id: 'abc123' }, undefined, undefined, stub<ExtensionToolContext>('ctx'));
    for (const result of [started, stopped]) {
      const details = result.details;
      assert.ok(details, 'the result has details');
      assert.equal(details.agentId, 'abc123');
      assert.equal('activity' in details, false);
      assert.equal('toolCalls' in details, false);
    }
  });
});
