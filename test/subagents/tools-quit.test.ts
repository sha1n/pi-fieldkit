import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { Notification, Registry } from '../../extensions/subagents/registry.ts';
import { SHUTDOWN_WORST_CASE_MS } from '../../extensions/subagents/rpc-child.ts';
import { DEFAULT_ABORT_GRACE_MS, STEER_ACK_TIMEOUT_MS } from '../../extensions/subagents/run.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { SubagentTools } from '../../extensions/subagents/tools.ts';
import { fakeSpawner, flush, waitFor, waitForState, type FakeBehaviour, type FakeSpawner } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createRegistry, ABORTED_WAIT_GRACE_MS } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const STEP_MS = 10;
const WORKER = { name: 'worker', description: 'a test worker', systemPrompt: '', source: 'built-in' } as AgentDefinition;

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
  details?: { status?: string };
}

interface Harness {
  registry: Registry;
  tools: SubagentTools;
  spawner: FakeSpawner;
  notifications: Notification[];
}

function harness(behaviour: FakeBehaviour): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'tools-quit-'));
  tempDirs.push(dir);
  // The real path: a resume checks the session directory with symbolic links resolved.
  const sessionDir = realpathSync(mkdtempSync(join(tmpdir(), 'tools-quit-sessions-')));
  tempDirs.push(sessionDir);
  const spawner = fakeSpawner({ ...behaviour, sessionDir });
  const notifications: Notification[] = [];
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
    runDefaults: { spawn: spawner.spawn, systemPromptDir: dir, sessionDir },
    appendEntry: () => {},
    notify: (notification) => notifications.push(notification),
    isCurrent: () => true,
  });
  const tools = createSubagentTools({
    registry,
    definitions: () => [WORKER],
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  return { registry, tools, spawner, notifications };
}

function call(tool: { execute: unknown }, params: Record<string, unknown>, signal: AbortSignal) {
  const settled: { result?: ToolResult; error?: unknown; at?: number } = {};
  type Execute = (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
  void (tool.execute as Execute)('call_1', params, signal, undefined, { cwd: import.meta.dirname, hasUI: false }).then(
    (result) => {
      settled.result = result;
      settled.at = Date.now();
    },
    (error) => (settled.error = error),
  );
  return { settled, done: () => 'result' in settled || 'error' in settled };
}

const textOf = (result: ToolResult | undefined) => result?.content.find((block) => block.type === 'text')?.text ?? '';

async function foregroundAgent(h: Harness, controller: AbortController) {
  const pending = call(h.tools.agent, { description: 'd', prompt: 'p', subagent_type: 'worker' }, controller.signal);
  await waitFor(() => h.registry.list()[0]?.state === 'running', 'the foreground run to be running');
  const [view] = h.registry.list();
  assert.equal(view.state, 'running');
  return { pending, agentId: view.agentId };
}

async function startBackground(h: Harness): Promise<string> {
  const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
  await waitForState(h.registry, agentId, 'running');
  assert.equal(h.registry.get(agentId)?.state, 'running');
  return agentId;
}

describe('the quit path: abort, then shutdown (#29)', () => {
  it('an aborted foreground Agent returns within the abort grace, and the shutdown then finishes within its worst case', async () => {
    const h = harness({ honourAbort: false });
    const controller = new AbortController();
    const { pending, agentId } = await foregroundAgent(h, controller);

    const abortedAt = Date.now();
    controller.abort();
    await advance(ABORTED_WAIT_GRACE_MS - STEP_MS);
    assert.equal(pending.done(), false, 'the call gives the stop its grace');
    await advance(2 * STEP_MS, pending.done);
    assert.ok(pending.done(), 'the call returned after the abort grace');
    assert.ok(pending.settled.at! - abortedAt <= ABORTED_WAIT_GRACE_MS);
    assert.equal(pending.settled.result?.isError, true);
    assert.match(textOf(pending.settled.result), new RegExp(`${agentId} is being stopped.*notification`));
    assert.equal(h.registry.get(agentId)?.state, 'running', 'the stop continues in the background');

    const shutdownAt = Date.now();
    let doneAt: number | undefined;
    void h.registry.shutdown().then(() => (doneAt = Date.now()));
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => doneAt !== undefined);
    assert.ok(doneAt !== undefined && doneAt - shutdownAt <= SHUTDOWN_WORST_CASE_MS, 'shutdown within its worst case');
    assert.deepEqual(h.notifications, [], 'nothing is notified at shutdown');
  });

  it('an aborted foreground Agent whose child honours the abort returns the stopped result without waiting for the exit', async () => {
    const h = harness({ honourAbort: true });
    const controller = new AbortController();
    const { pending, agentId } = await foregroundAgent(h, controller);
    controller.abort();
    await flush();
    assert.ok(pending.done(), 'returned without any timer advancing');
    assert.equal(pending.settled.result?.details?.status, 'stopped');
    await advance(DEFAULT_ABORT_GRACE_MS);
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    assert.deepEqual(h.notifications, [], 'the call reported the end');
  });

  it('an aborted foreground Agent that outlives the abort grace is notified exactly once when it stops', async () => {
    const h = harness({ honourAbort: false });
    const controller = new AbortController();
    const { pending, agentId } = await foregroundAgent(h, controller);
    controller.abort();
    await advance(ABORTED_WAIT_GRACE_MS + STEP_MS, pending.done);
    assert.ok(pending.done());
    await advance(DEFAULT_ABORT_GRACE_MS + 1_000);
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.agentId, agentId);
    assert.equal(h.notifications[0].summary.status, 'stopped');
  });
});

describe('TaskStop completion reports (#29)', () => {
  it('an aborted TaskStop of a foreground run: the stop is notified exactly once', async () => {
    const h = harness({ honourAbort: false });
    const agentId = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: false }).agentId;
    await waitForState(h.registry, agentId, 'running');
    const controller = new AbortController();
    const pending = call(h.tools.taskStop, { task_id: agentId }, controller.signal);
    await advance(100);
    controller.abort();
    await flush();
    assert.ok(pending.done());
    assert.match(textOf(pending.settled.result), /stop continues in the background.*notification/);
    await advance(DEFAULT_ABORT_GRACE_MS + 1_000);
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.agentId, agentId);
  });

  it('an aborted TaskStop of a background run: the stop is notified exactly once', async () => {
    const h = harness({ honourAbort: false });
    const agentId = await startBackground(h);
    const controller = new AbortController();
    const pending = call(h.tools.taskStop, { task_id: agentId }, controller.signal);
    await advance(100);
    controller.abort();
    await flush();
    assert.ok(pending.done());
    await advance(DEFAULT_ABORT_GRACE_MS + 1_000);
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    assert.equal(h.notifications.length, 1);
  });

  it('a TaskStop that returns the result of a background run is its only report', async () => {
    const h = harness({ honourAbort: true });
    const agentId = await startBackground(h);
    const pending = call(h.tools.taskStop, { task_id: agentId }, new AbortController().signal);
    await advance(1_000, pending.done);
    assert.ok(pending.done());
    assert.match(textOf(pending.settled.result), new RegExp(`^Agent ${agentId} is stopped`));
    await advance(1_000);
    assert.deepEqual(h.notifications, []);
  });
});

describe('SendMessage acknowledgment wait (#29)', () => {
  it('stops waiting exactly at STEER_ACK_TIMEOUT_MS, claims nothing about the run, and leaves it running', async () => {
    const h = harness({ ackSteer: false });
    const agentId = await startBackground(h);
    const startedAt = Date.now();
    const pending = call(h.tools.sendMessage, { to: agentId, message: 'steer me' }, new AbortController().signal);
    await advance(STEER_ACK_TIMEOUT_MS - STEP_MS);
    assert.equal(pending.done(), false, 'still waiting before the deadline');
    await advance(STEP_MS, pending.done);
    assert.ok(pending.done());
    assert.equal(pending.settled.at! - startedAt, STEER_ACK_TIMEOUT_MS);
    const text = textOf(pending.settled.result);
    assert.match(text, /wait timed out/);
    assert.doesNotMatch(text, /running/);
    assert.equal(h.registry.get(agentId)?.state, 'running');
  });

  it('an aborted wait says that the run is not stopped', async () => {
    const h = harness({ ackSteer: false });
    const agentId = await startBackground(h);
    const controller = new AbortController();
    const pending = call(h.tools.sendMessage, { to: agentId, message: 'steer me' }, controller.signal);
    await advance(100);
    controller.abort();
    await flush();
    assert.match(textOf(pending.settled.result), /aborted.*the run is not stopped/);
    assert.equal(h.registry.get(agentId)?.state, 'running');
  });
});

describe('one report per attempt (#29)', () => {
  it('overlapping TaskStop calls: the first reports the result, the other says so, and nothing is notified', async () => {
    const h = harness({ honourAbort: true });
    const agentId = await startBackground(h);
    const first = call(h.tools.taskStop, { task_id: agentId }, new AbortController().signal);
    const second = call(h.tools.taskStop, { task_id: agentId }, new AbortController().signal);
    await advance(1_000, () => first.done() && second.done());
    assert.ok(first.done() && second.done());
    assert.match(textOf(first.settled.result), new RegExp(`^Agent ${agentId} is stopped\\.`));
    assert.equal(textOf(second.settled.result), `Agent ${agentId} is stopped. Another call reports its result.`);
    await advance(1_000);
    assert.deepEqual(h.notifications, []);
  });

  it('an owed report survives an immediate resume: the ended attempt is notified exactly once', async () => {
    const h = harness({ honourAbort: false });
    const agentId = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: false }).agentId;
    await waitForState(h.registry, agentId, 'running');
    const controller = new AbortController();
    const stop = call(h.tools.taskStop, { task_id: agentId }, controller.signal);
    await flush();
    controller.abort();
    await flush();
    assert.ok(stop.done());
    await advance(DEFAULT_ABORT_GRACE_MS + STEP_MS, () => h.registry.get(agentId)?.state === 'stopped');
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    h.registry.resume(agentId, 'again', { background: false });
    assert.equal(h.registry.get(agentId)?.state, 'starting', 'resumed before the stopped attempt was published');
    assert.equal(h.notifications.length, 0);
    await advance(1_000);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.status, 'stopped');
    void h.registry.shutdown();
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS);
    assert.equal(h.notifications.length, 1);
  });

  it('an aborted foreground SendMessage resume returns within the abort grace and is notified exactly once', async () => {
    const h = harness({ honourAbort: false });
    const agentId = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: false }).agentId;
    await waitForState(h.registry, agentId, 'running');
    h.spawner.children[0].settle();
    await flush();
    h.spawner.children[0].exit(0);
    await advance(1_000, () => h.registry.get(agentId)?.state === 'completed');
    assert.equal(h.registry.get(agentId)?.state, 'completed');

    const controller = new AbortController();
    const resumed = call(h.tools.sendMessage, { to: agentId, message: 'more' }, controller.signal);
    await waitForState(h.registry, agentId, 'running');
    assert.equal(h.registry.get(agentId)?.state, 'running');
    controller.abort();
    await advance(ABORTED_WAIT_GRACE_MS + STEP_MS, resumed.done);
    assert.ok(resumed.done());
    assert.match(textOf(resumed.settled.result), new RegExp(`${agentId} is being stopped`));
    await advance(DEFAULT_ABORT_GRACE_MS + 1_000);
    assert.equal(h.registry.get(agentId)?.state, 'stopped');
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.status, 'stopped');
  });
});
