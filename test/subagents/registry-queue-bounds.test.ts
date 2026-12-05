import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import * as registryModule from '../../extensions/subagents/registry.ts';
import { createRegistry, SUBAGENT_RUN_ENTRY, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput, RunState } from '../../extensions/subagents/run.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';
import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { stub } from '../helpers/stub.ts';
import { waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const QUEUE_LIMIT = 64;
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TURNS_CHILD = join(import.meta.dirname, 'fixtures', 'turns-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];
const DEFINITIONS: AgentDefinition[] = [
  { name: 'general-purpose', description: 'General.', systemPrompt: 'You are general.', source: 'built-in' },
];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A registry with one slot; run type `session` settles, any other type never settles until stopped. */
function harness(setup: { dir?: string; onResolve?: (run: { agentId: string; type: string }) => void } = {}) {
  const dir = setup.dir ?? realpathSync(mkdtempSync(join(tmpdir(), 'queue-bounds-')));
  if (setup.dir === undefined) tempDirs.push(dir);
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const records: unknown[] = [];
  const spawn: SpawnFunction = (cmd, args, spawnOptions) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    return proc;
  };
  const registry = createRegistry({
    maxConcurrent: 1,
    resolveChild: ({ agentId, type }) => {
      setup.onResolve?.({ agentId, type });
      return {
        systemPrompt: `You are a ${type} test subagent.\n`,
        buildLaunch: (input: LaunchInput): ChildLaunch => {
          launches.push({ agentId, input });
          return {
            command: process.execPath,
            args: [type === 'session' ? SESSION_CHILD : TURNS_CHILD],
            cwd: import.meta.dirname,
            env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: join(dir, `${agentId}.jsonl`) }) },
          };
        },
      };
    },
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: (_customType, data) => records.push(structuredClone(data)),
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  const tools = createSubagentTools({
    registry,
    definitions: () => DEFINITIONS,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  return { registry, tools, launches, records, dir };
}

type Harness = ReturnType<typeof harness>;

const toolContext = stub<ExtensionToolContext>('ctx');
const state = (h: Harness, agentId: string) => h.registry.get(agentId)?.state;
const queuedCount = (h: Harness) => h.registry.list().filter((view) => view.state === 'queued').length;
const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

function assertQueueFullMessage(message: string): void {
  assert.match(message, /queue/i, message);
  assert.match(message, /full/i, message);
  assert.match(message, new RegExp(`\\b${QUEUE_LIMIT}\\b`), message);
}

function startHang(h: Harness, n: number): string {
  return h.registry.start({ type: 'hang', description: `run ${n}`, prompt: 'p' }).agentId;
}

/** Occupies the only slot with a running child, then queues `queued` more runs behind it. */
async function fill(h: Harness, queued: number): Promise<{ blocker: string; queuedIds: string[] }> {
  const blocker = startHang(h, 0);
  await waitFor(() => state(h, blocker) === 'running', 'blocker running');
  const queuedIds = Array.from({ length: queued }, (_, i) => startHang(h, i + 1));
  assert.equal(queuedCount(h), queued);
  return { blocker, queuedIds };
}

async function finishedAgent(h: Harness): Promise<string> {
  const agentId = h.registry.start({ type: 'session', description: 'finished', prompt: 'p' }).agentId;
  await h.registry.wait(agentId);
  assert.equal(state(h, agentId), 'completed');
  return agentId;
}

function startError(h: Harness): Error {
  try {
    h.registry.start({ type: 'hang', description: 'one too many', prompt: 'p' });
  } catch (error) {
    assert.ok(error instanceof Error, String(error));
    return error;
  }
  assert.fail('Registry.start accepted a run beyond the queue limit');
}

describe('the queued-run limit', () => {
  it('exports MAX_QUEUED_RUNS as 64', () => {
    assert.equal((registryModule as Record<string, unknown>).MAX_QUEUED_RUNS, QUEUE_LIMIT);
  });

  it('Registry.start throws once 64 runs are queued, and adds no run', async () => {
    const h = harness();
    await fill(h, QUEUE_LIMIT);
    const runs = h.registry.list().length;
    const records = h.records.length;
    assertQueueFullMessage(startError(h).message);
    assert.equal(h.registry.list().length, runs);
    assert.equal(h.records.length, records);
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assert.equal(h.launches.length, 1);
    await h.registry.shutdown();
  });

  it('accepts a start again once a queued run is stopped', async () => {
    const h = harness();
    const { queuedIds } = await fill(h, QUEUE_LIMIT);
    assert.equal(await h.registry.stop(queuedIds[10]), 'stopped');
    const accepted = startHang(h, 99);
    assert.equal(state(h, accepted), 'queued');
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    startError(h);
    await h.registry.shutdown();
  });

  it('accepts a start again once a queued run takes a slot', async () => {
    const h = harness();
    const { blocker, queuedIds } = await fill(h, QUEUE_LIMIT);
    startError(h);
    assert.equal(await h.registry.stop(blocker), 'stopped');
    await waitFor(() => state(h, queuedIds[0]) !== 'queued', 'first queued run leaves the queue');
    const accepted = startHang(h, 99);
    assert.equal(state(h, accepted), 'queued');
    await h.registry.shutdown();
  });

  it('a queued resume counts toward the limit', async () => {
    const h = harness();
    const resumed = await finishedAgent(h);
    await fill(h, QUEUE_LIMIT - 1);
    h.registry.resume(resumed, 'again', { background: true });
    assert.equal(state(h, resumed), 'queued');
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assertQueueFullMessage(startError(h).message);
    await h.registry.shutdown();
  });

  it('Registry.resume throws once 64 runs are queued, and leaves the run as it was', async () => {
    const h = harness();
    const resumed = await finishedAgent(h);
    await fill(h, QUEUE_LIMIT);
    const launches = h.launches.length;
    assert.throws(
      () => h.registry.resume(resumed, 'again', { background: true }),
      (error: unknown) => {
        assert.ok(error instanceof Error, String(error));
        assertQueueFullMessage(error.message);
        return true;
      },
    );
    assert.equal(state(h, resumed), 'completed');
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assert.equal(h.launches.length, launches);
    await h.registry.shutdown();
  });

  it('the Agent tool reports a full queue as an error result, with no run and no child', async () => {
    const h = harness();
    await fill(h, QUEUE_LIMIT);
    const runs = h.registry.list().length;
    const launches = h.launches.length;
    const result = await h.tools.agent.execute(
      'call',
      { description: 'one too many', prompt: 'p', run_in_background: true } as never,
      undefined,
      undefined,
      toolContext,
    );
    assert.equal(result.isError, true, textOf(result));
    assertQueueFullMessage(textOf(result));
    assert.equal(h.registry.list().length, runs);
    assert.equal(h.launches.length, launches);
    await h.registry.shutdown();
  });

  it('SendMessage to a finished agent reports a full queue as an error result, and does not resume it', async () => {
    const h = harness();
    const resumed = await finishedAgent(h);
    await fill(h, QUEUE_LIMIT);
    const launches = h.launches.length;
    const result = await h.tools.sendMessage.execute(
      'call',
      { to: resumed, message: 'more', run_in_background: true },
      undefined,
      undefined,
      toolContext,
    );
    assert.equal(result.isError, true, textOf(result));
    assertQueueFullMessage(textOf(result));
    assert.ok(TERMINAL.includes(state(h, resumed) as RunState), String(state(h, resumed)));
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assert.equal(h.launches.length, launches);
    await h.registry.shutdown();
  });
});

/** Arms a `resolveChild` hook that calls `Registry.start` once, re-entrantly, and records what that start did. */
function reentrantStart(getRegistry: () => Registry) {
  const probe = { armed: false, nested: undefined as { agentId?: string; error?: Error } | undefined };
  const onResolve = () => {
    if (!probe.armed) return;
    probe.armed = false;
    try {
      probe.nested = { agentId: getRegistry().start({ type: 'hang', description: 'nested', prompt: 'p' }).agentId };
    } catch (error) {
      assert.ok(error instanceof Error, String(error));
      probe.nested = { error };
    }
  };
  return { probe, onResolve };
}

function attempt(operation: () => unknown): Error | undefined {
  try {
    operation();
    return undefined;
  } catch (error) {
    assert.ok(error instanceof Error, String(error));
    return error;
  }
}

describe('the queued-run limit under re-entrant child resolution', () => {
  it('a start from resolveChild during a start cannot queue a 65th run', async () => {
    let registry!: Registry;
    const { probe, onResolve } = reentrantStart(() => registry);
    const h = harness({ onResolve });
    registry = h.registry;
    await fill(h, QUEUE_LIMIT - 1);
    const runs = h.registry.list().length;
    probe.armed = true;
    const outer = attempt(() => startHang(h, 99));
    assert.ok(probe.nested, 'resolveChild did not run the nested start');
    const errors = [outer, probe.nested.error].filter((error) => error !== undefined);
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assert.equal(errors.length, 1, `expected exactly one refused start, got ${errors.length}`);
    assertQueueFullMessage(errors[0].message);
    assert.equal(h.registry.list().length, runs + 1);
    await h.registry.shutdown();
  });

  it('a start from resolveChild during the first resume of a restored run cannot queue a 65th run', async () => {
    const source = harness();
    const restoredId = await finishedAgent(source);
    await source.registry.shutdown();
    let registry!: Registry;
    const { probe, onResolve } = reentrantStart(() => registry);
    const h = harness({ dir: source.dir, onResolve });
    registry = h.registry;
    h.registry.restore(source.records.map((data) => ({ type: 'custom', customType: SUBAGENT_RUN_ENTRY, data })));
    assert.equal(state(h, restoredId), 'completed');
    await fill(h, QUEUE_LIMIT - 1);
    const runs = h.registry.list().length;
    probe.armed = true;
    const resumeError = attempt(() => h.registry.resume(restoredId, 'again', { background: true }));
    assert.ok(probe.nested, 'resolveChild did not run the nested start');
    const errors = [resumeError, probe.nested.error].filter((error) => error !== undefined);
    assert.equal(queuedCount(h), QUEUE_LIMIT);
    assert.equal(errors.length, 1, `expected exactly one refused operation, got ${errors.length}`);
    assertQueueFullMessage(errors[0].message);
    if (resumeError) {
      assert.equal(state(h, restoredId), 'completed');
      assert.equal(h.registry.list().length, runs + 1);
    } else {
      assert.equal(state(h, restoredId), 'queued');
      assert.equal(h.registry.list().length, runs);
    }
    await h.registry.shutdown();
  });
});
