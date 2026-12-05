import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { Registry } from '../../extensions/subagents/registry.ts';
import * as runModule from '../../extensions/subagents/run.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { SubagentTools } from '../../extensions/subagents/tools.ts';
import { fakeSpawner, flush, waitForState, type FakeBehaviour, type FakeSpawner } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

/** Issue #29: the contract's steering acknowledgment deadline. */
const STEER_BOUND_MS = 5_000;
const STEP_MS = 10;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
afterEach(() => mock.timers.reset());

async function advance(ms: number, until?: () => boolean): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    if (until?.()) return;
    mock.timers.tick(STEP_MS);
    await flush();
  }
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

type Execute = (id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: undefined, ctx: unknown) => Promise<ToolResult>;

async function harness(
  behaviour: FakeBehaviour,
): Promise<{ registry: Registry; tools: SubagentTools; spawner: FakeSpawner; agentId: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'tools-waits-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner(behaviour);
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: () => ({ command: 'fake-pi', args: [] }),
    }),
    runDefaults: { spawn: spawner.spawn, systemPromptDir: dir },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  const tools = createSubagentTools({
    registry,
    definitions: () => [],
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  const { agentId } = registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
  await waitForState(registry, agentId, 'running');
  assert.equal(registry.get(agentId)?.state, 'running');
  return { registry, tools, spawner, agentId };
}

function call(tool: { execute: unknown }, params: Record<string, unknown>, signal: AbortSignal) {
  const settled: { result?: ToolResult; error?: unknown } = {};
  const promise = (tool.execute as Execute)('call_1', params, signal, undefined, { cwd: import.meta.dirname, hasUI: false }).then(
    (result) => (settled.result = result),
    (error) => (settled.error = error),
  );
  return { settled, promise, done: () => 'result' in settled || 'error' in settled };
}

const textOf = (result: ToolResult | undefined) => result?.content.find((block) => block.type === 'text')?.text ?? '';

describe('SendMessage steering waits (#29)', () => {
  it('waits for the acknowledgment exactly until the steering deadline', async () => {
    const { tools, agentId } = await harness({ ackSteer: false });
    const startedAt = Date.now();
    const pending = call(tools.sendMessage, { to: agentId, message: 'steer me' }, new AbortController().signal);
    await advance(STEER_BOUND_MS - STEP_MS);
    assert.equal(pending.done(), false, `returned before ${STEER_BOUND_MS} ms`);
    await advance(STEP_MS);
    assert.ok(pending.done(), `still waiting at ${STEER_BOUND_MS} ms`);
    assert.equal(Date.now() - startedAt, STEER_BOUND_MS);
  });

  it('returns within 5 s with a clear result when the child never acknowledges the steer', async () => {
    const { tools, agentId } = await harness({ ackSteer: false });
    const pending = call(tools.sendMessage, { to: agentId, message: 'steer me' }, new AbortController().signal);
    await advance(STEER_BOUND_MS + STEP_MS, pending.done);
    assert.ok(pending.done(), `SendMessage still waiting after ${STEER_BOUND_MS} ms`);
    assert.equal(pending.settled.error, undefined);
    const text = textOf(pending.settled.result);
    assert.match(text, new RegExp(agentId));
    assert.match(text, /acknowledg|timed? ?out/i);
  });

  it('returns promptly with a clear result when its signal aborts while waiting for the acknowledgment', async () => {
    const { tools, agentId } = await harness({ ackSteer: false });
    const controller = new AbortController();
    const pending = call(tools.sendMessage, { to: agentId, message: 'steer me' }, controller.signal);
    await advance(100);
    assert.equal(pending.done(), false, 'the unacknowledged steer is still pending');
    controller.abort();
    await flush();
    assert.ok(pending.done(), 'SendMessage did not return when its signal aborted');
    assert.equal(pending.settled.error, undefined);
    const text = textOf(pending.settled.result);
    assert.match(text, new RegExp(agentId));
    assert.match(text, /abort|cancel/i);
  });

  it('keeps the success result when the child acknowledges the steer', async () => {
    const { tools, agentId } = await harness({ ackSteer: true });
    const pending = call(tools.sendMessage, { to: agentId, message: 'steer me' }, new AbortController().signal);
    await flush();
    assert.ok(pending.done());
    assert.match(textOf(pending.settled.result), new RegExp(`^Message sent to agent ${agentId} \\(worker\\)`));
  });
});

describe('TaskStop waits (#29)', () => {
  it('returns promptly when its signal aborts, and the stop still completes in the background', async () => {
    const { registry, tools, agentId } = await harness({ honourAbort: false });
    const controller = new AbortController();
    const pending = call(tools.taskStop, { task_id: agentId }, controller.signal);
    await advance(100);
    assert.equal(pending.done(), false, 'the stop is still waiting for the child');
    controller.abort();
    await flush();
    assert.ok(pending.done(), 'TaskStop did not return when its signal aborted');
    assert.equal(pending.settled.error, undefined);
    assert.match(textOf(pending.settled.result), new RegExp(agentId));

    await advance(runModule.DEFAULT_ABORT_GRACE_MS + STEP_MS, () => registry.get(agentId)?.state === 'stopped');
    assert.equal(registry.get(agentId)?.state, 'stopped', 'the stop proceeds after the tool returned');
  });
});
