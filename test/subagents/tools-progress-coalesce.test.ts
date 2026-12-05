import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { RunSummary } from '../../extensions/subagents/output.ts';
import type { Registry, RunView, WaitOutcome } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { AgentToolDetails, SubagentTools } from '../../extensions/subagents/tools.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';
import { NOW, runView } from './fixtures/run-views.ts';
import { enableMockTimers } from '../helpers/mock-timers.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');
const { COALESCE_MS } = await import('../../extensions/subagents/ui/coalesce.ts');

beforeEach(enableMockTimers);
afterEach(() => mock.timers.reset());

interface Partial {
  content: Array<{ type: string; text?: string }>;
  details: AgentToolDetails;
}

const DEFINITION: AgentDefinition = {
  name: 'explore',
  description: 'The explore test agent.',
  systemPrompt: '',
  source: 'built-in',
};

/** A registry double for one foreground run whose events and outcome the test drives. */
function scriptedRegistry() {
  const listeners = new Set<(view: RunView) => void>();
  let current = runView({ agentId: 'a1', state: 'queued', startedAt: undefined });
  let settle: (outcome: WaitOutcome) => void = () => {};
  const registry = stub<Registry>('registry', {
    start: () => current,
    get: () => current,
    list: () => [current],
    subscribe(listener: (view: RunView) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    wait: () => new Promise<WaitOutcome>((resolve) => (settle = resolve)),
  });
  return {
    registry,
    emit(view: RunView) {
      current = view;
      for (const listener of [...listeners]) listener(view);
    },
    finish(view: RunView) {
      this.emit(view);
      const summary: RunSummary = {
        agentId: view.agentId,
        type: view.type,
        description: view.description,
        status: view.state as RunSummary['status'],
        turns: view.turns,
        tokens: 0,
        cost: 0,
        finalText: 'final answer',
        sessionFile: '',
      };
      settle({ kind: 'terminal', summary, ended: view });
    },
  };
}

function start() {
  const scripted = scriptedRegistry();
  const tools: SubagentTools = createSubagentTools({
    registry: scripted.registry,
    definitions: () => [DEFINITION],
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  const updates: Array<{ at: number; partial: Partial }> = [];
  const execute = tools.agent.execute as unknown as (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: (partial: Partial) => void,
    ctx: unknown,
  ) => Promise<{ details: AgentToolDetails }>;
  const result = execute(
    'call_1',
    { description: 'Find auth code', prompt: 'p', subagent_type: 'explore' },
    new AbortController().signal,
    (partial) => void updates.push({ at: Date.now(), partial: structuredClone(partial) }),
    { cwd: import.meta.dirname, hasUI: false },
  );
  return { ...scripted, updates, result };
}

const streaming = (i: number) =>
  runView({
    agentId: 'a1',
    toolCalls: 1,
    activity: ['read README.md'],
    usage: { input: 1_000 + i, output: 10 + i, cacheRead: 0, cacheWrite: 0, cost: 0 },
  });

describe('Agent tool progress updates', () => {
  it('publishes a bounded number of updates per second for a streaming child', async () => {
    const run = start();
    for (let t = 0; t < 1_000; t++) {
      run.emit(streaming(t));
      mock.timers.tick(1);
    }
    assert.ok(run.updates.length <= Math.ceil(1_000 / COALESCE_MS) + 2, `${run.updates.length} updates in one second`);
    run.finish(runView({ agentId: 'a1', state: 'completed', endedAt: NOW }));
    await run.result;
  });

  it('does not publish an update for an event that changes no visible progress', async () => {
    const run = start();
    run.emit(streaming(0));
    mock.timers.tick(COALESCE_MS * 3);
    const before = run.updates.length;
    for (let i = 0; i < 20; i++) {
      run.emit(streaming(0));
      mock.timers.tick(COALESCE_MS);
    }
    assert.equal(run.updates.length, before);
    run.finish(runView({ agentId: 'a1', state: 'completed', endedAt: NOW }));
    await run.result;
  });

  it('publishes the latest progress of a rate-limited burst', async () => {
    const run = start();
    for (let t = 0; t < 300; t++) {
      run.emit(runView({ agentId: 'a1', toolCalls: t + 1, activity: [`tool ${t + 1}`] }));
      mock.timers.tick(1);
    }
    mock.timers.tick(COALESCE_MS);
    const last = run.updates.at(-1)?.partial;
    assert.equal(last?.details.toolCalls, 300);
    assert.deepEqual(last?.details.activity, ['tool 300']);
    run.finish(runView({ agentId: 'a1', state: 'completed', endedAt: NOW }));
    await run.result;
  });

  it('returns the final state even when the run ends inside a rate-limited window', async () => {
    const run = start();
    for (let t = 0; t < 50; t++) {
      run.emit(streaming(t));
      mock.timers.tick(1);
    }
    run.finish(runView({ agentId: 'a1', state: 'failed', endedAt: NOW }));
    const result = await run.result;
    assert.equal(result.details.status, 'failed');
  });

  it('publishes no stale progress after the run ends', async () => {
    const run = start();
    for (let t = 0; t < 50; t++) {
      run.emit(streaming(t));
      mock.timers.tick(1);
    }
    run.finish(runView({ agentId: 'a1', state: 'completed', endedAt: NOW }));
    await run.result;
    const before = run.updates.length;
    mock.timers.tick(COALESCE_MS * 3);
    assert.equal(run.updates.length, before);
  });
});
