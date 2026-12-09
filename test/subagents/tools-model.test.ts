import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { Registry, RunView, StartRequest } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

type AvailableModel = ReturnType<ExtensionToolContext['modelRegistry']['getAvailable']>[number];
type SessionModel = NonNullable<ExtensionToolContext['model']>;

const DEFINITIONS: AgentDefinition[] = [
  { name: 'general-purpose', description: 'd', systemPrompt: '', source: 'built-in', background: false },
];

const AVAILABLE = [
  ['anthropic', 'claude-sonnet-4'],
  ['openai', 'gpt-5'],
  ['bedrock', 'claude-sonnet-4'],
].map(([provider, id]) => stub<AvailableModel>(`${provider}/${id}`, { provider, id }));

function view(model: string | undefined): RunView {
  return {
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'Find things',
    background: true,
    state: 'running',
    model,
    sessionFile: undefined,
    reason: undefined,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 0,
    contextTokens: undefined,
    contextWindow: undefined,
    activity: [],
    startedAt: 1,
    endedAt: undefined,
    transcript: stub<RunView['transcript']>('transcript', {
      released: false,
      toolCallCount: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    }),
  };
}

function harness() {
  const starts: StartRequest[] = [];
  const registry = stub<Registry>('registry', {
    start(request: StartRequest) {
      starts.push(request);
      return view(request.model);
    },
  });
  const tools = createSubagentTools({
    registry,
    definitions: () => DEFINITIONS,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  return { agent: tools.agent, starts };
}

/**
 * A tool context whose session model is on `sessionProvider`; `getAvailable` is the runnable catalog and `getAll`
 * Pi's complete catalog, by default the runnable one.
 */
const contextWith = (all: AvailableModel[] = AVAILABLE, sessionProvider = 'anthropic') =>
  stub<ExtensionToolContext>('ctx', {
    cwd: import.meta.dirname,
    mode: 'print',
    hasUI: false,
    model: stub<SessionModel>('session model', { provider: sessionProvider, id: 'claude-opus-4' }),
    modelRegistry: stub<ExtensionToolContext['modelRegistry']>('modelRegistry', {
      getAvailable: () => AVAILABLE,
      getAll: () => all,
    }),
  });
const ctx = contextWith();

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

const run = (agent: ReturnType<typeof harness>['agent'], extra: Record<string, unknown>, context = ctx) =>
  agent.execute(
    'c1',
    { description: 'Find things', prompt: 'p', run_in_background: true, ...extra } as never,
    undefined,
    undefined,
    context,
  );

describe('Agent model argument', () => {
  it('rejects "null" with a tool error naming the value and listing runnable models, before starting a run', async () => {
    const h = harness();
    const result = await run(h.agent, { model: 'null' });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.ok(text.includes('"null"'), text);
    assert.ok(text.includes('anthropic/claude-sonnet-4'), text);
    assert.ok(text.includes('openai/gpt-5'), text);
    assert.equal(result.details, undefined);
    assert.equal(h.starts.length, 0, 'no run was started');
  });

  it('rejects a misspelled id and a thinking suffix without starting a run', async () => {
    for (const model of ['claude-sonet-4', 'anthropic/claude-sonnet-4:high', 'claude-sonnet']) {
      const h = harness();
      const result = await run(h.agent, { model });
      assert.equal(result.isError, true, model);
      assert.ok(textOf(result).includes(`"${model}"`), textOf(result));
      assert.equal(h.starts.length, 0, `no run was started for ${model}`);
    }
  });

  it('starts a bare id on the session provider', async () => {
    const h = harness();
    const result = await run(h.agent, { model: 'claude-sonnet-4' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.starts.length, 1);
    assert.equal(h.starts[0]!.model, 'anthropic/claude-sonnet-4');
  });

  it('starts a bare id unique to another provider on that provider', async () => {
    const h = harness();
    const result = await run(h.agent, { model: 'gpt-5' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.starts[0]!.model, 'openai/gpt-5');
  });

  it('starts an exact provider/id unchanged', async () => {
    const h = harness();
    const result = await run(h.agent, { model: 'bedrock/claude-sonnet-4' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.starts[0]!.model, 'bedrock/claude-sonnet-4');
  });

  it('starts with the resolved provider next to the provider/id, for an exact and a bare model', async () => {
    for (const [model, qualified, provider] of [
      ['bedrock/claude-sonnet-4', 'bedrock/claude-sonnet-4', 'bedrock'],
      ['claude-sonnet-4', 'anthropic/claude-sonnet-4', 'anthropic'],
    ]) {
      const h = harness();
      const result = await run(h.agent, { model });
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(h.starts[0]!.model, qualified);
      assert.equal(h.starts[0]!.modelProvider, provider, model);
    }
  });

  it('without a model, starts with no override and does not read the model catalog', async () => {
    const h = harness();
    const bare = stub<ExtensionToolContext>('ctx', { cwd: import.meta.dirname, mode: 'print', hasUI: false });
    const result = await run(h.agent, {}, bare);
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.starts.length, 1);
    assert.equal(h.starts[0]!.model, undefined);
    assert.equal(h.starts[0]!.modelProvider, undefined);
  });

  it('rejects an empty or whitespace-only model like any unknown value: names it on one line as "", lists runnable models, starts no run', async () => {
    for (const model of ['', '   ', '\t']) {
      const h = harness();
      const result = await run(h.agent, { model });
      assert.equal(result.isError, true, JSON.stringify(model));
      const text = textOf(result);
      assert.ok(text.includes('Unknown model ""'), text);
      assert.doesNotMatch(text, /[\t\n]/);
      assert.ok(text.includes('anthropic/claude-sonnet-4'), text);
      assert.ok(text.includes('openai/gpt-5'), text);
      assert.doesNotMatch(text, /Invalid Agent parameters/);
      assert.equal(h.starts.length, 0, `no run was started for ${JSON.stringify(model)}`);
    }
  });

  it("rejects a model that collides in case with an entry only Pi's complete catalog has, without starting a run", async () => {
    const unavailable = stub<AvailableModel>('Bedrock/Claude-Sonnet-4', { provider: 'Bedrock', id: 'Claude-Sonnet-4' });
    for (const all of [
      [unavailable, ...AVAILABLE],
      [...AVAILABLE, unavailable],
    ]) {
      for (const model of ['bedrock/claude-sonnet-4', 'claude-sonnet-4']) {
        const h = harness();
        const context = contextWith(all, model === 'claude-sonnet-4' ? 'bedrock' : 'anthropic');
        const result = await run(h.agent, { model }, context);
        assert.equal(result.isError, true, `${model}: ${textOf(result)}`);
        const text = textOf(result);
        assert.ok(text.includes(`"${model}"`), text);
        assert.match(text, /ambiguous/);
        assert.match(text, /case-insensitive/);
        assert.ok(text.includes('Bedrock/Claude-Sonnet-4'), text);
        assert.ok(text.includes('bedrock/claude-sonnet-4'), text);
        assert.equal(h.starts.length, 0, `no run was started for ${model}`);
      }
    }
  });

  it('starts a model whose complete catalog has unavailable entries that collide with none', async () => {
    const unavailable = stub<AvailableModel>('mistral/claude-sonnet-4', { provider: 'mistral', id: 'Claude-Sonnet-4' });
    const h = harness();
    const result = await run(h.agent, { model: 'bedrock/claude-sonnet-4' }, contextWith([unavailable, ...AVAILABLE]));
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.starts[0]!.model, 'bedrock/claude-sonnet-4');
    assert.equal(h.starts[0]!.modelProvider, 'bedrock');
  });

  it('still rejects a non-string model as an invalid parameter without starting a run', async () => {
    for (const model of [42, null, { id: 'gpt-5' }]) {
      const h = harness();
      const result = await run(h.agent, { model });
      assert.equal(result.isError, true, JSON.stringify(model));
      assert.match(textOf(result), /Invalid Agent parameters: "model"/);
      assert.equal(h.starts.length, 0);
    }
  });
});
