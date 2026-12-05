import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_OUTPUT_BYTES, formatNotification } from '../../extensions/subagents/output.ts';
import {
  SUBAGENT_RUN_ENTRY,
  createRegistry,
  type Notification,
  type Registry,
  type RegistryOptions,
  type RunView,
  type SubagentRunRecord,
} from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput, RunState } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
/** The session directory of every harness, at its real path: a resume checks it with symbolic links resolved. */
const SESSIONS = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-')));
tempDirs.push(SESSIONS);
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'registry-test-'));
  tempDirs.push(dir);
  return dir;
}

/**
 * The run `type` selects the child: `session` is session-child.mjs, any other
 * type is a stub-child.mjs scenario of the same name.
 */
interface HarnessOptions {
  maxConcurrent?: number;
  stubOptions?: Record<string, unknown>;
  isCurrent?: () => boolean;
  createAgentId?: () => string;
  runDefaults?: Partial<RegistryOptions['runDefaults']>;
  isKnownModel?: RegistryOptions['isKnownModel'];
}

interface Harness {
  registry: Registry;
  records: SubagentRunRecord[];
  notifications: Notification[];
  launches: Array<{ agentId: string; input: LaunchInput }>;
  pids: number[];
  events: RunView[];
  sessionFile: (agentId: string) => string;
}

function harness(options: HarnessOptions = {}): Harness {
  const dir = tempDir();
  const records: SubagentRunRecord[] = [];
  const notifications: Notification[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const pids: number[] = [];
  const events: RunView[] = [];
  const sessionFile = (agentId: string) => existingFile(join(SESSIONS, `${agentId}.jsonl`));
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  });
  const registry = createRegistry({
    maxConcurrent: options.maxConcurrent ?? 4,
    resolveChild: ({ agentId, type }) => ({
      systemPrompt: `You are a ${type} test subagent.\n`,
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        const script = type === 'session' ? [SESSION_CHILD] : [STUB, '--scenario', type];
        const stubOptions = { sessionFile: sessionFile(agentId), ...options.stubOptions };
        return {
          command: process.execPath,
          args: script,
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify(stubOptions) },
        };
      },
    }),
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: SESSIONS,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
      ...options.runDefaults,
    },
    appendEntry: (customType, data) => {
      assert.equal(customType, SUBAGENT_RUN_ENTRY);
      records.push(structuredClone(data));
    },
    notify: (notification) => notifications.push(notification),
    isCurrent: options.isCurrent ?? (() => true),
    createAgentId: options.createAgentId,
    isKnownModel: options.isKnownModel ?? (() => true),
  });
  registries.push(registry);
  registry.subscribe((view) => events.push({ ...view }));
  return { registry, records, notifications, launches, pids, events, sessionFile };
}

const state = (h: Harness, agentId: string) => h.registry.get(agentId)?.state;

const waitForState = (h: Harness, agentId: string, wanted: RunState) => waitFor(() => state(h, agentId) === wanted, `${agentId} ${wanted}`);

const waitForTerminal = (h: Harness, agentId: string) =>
  waitFor(() => TERMINAL.includes(state(h, agentId) as RunState), `${agentId} terminal`);

async function waitNoProcess(h: Harness): Promise<void> {
  await waitFor(() => h.pids.every((pid) => !isAlive(pid)), 'no child process');
}

/** States of one run as seen by change listeners, consecutive duplicates removed. */
function statesOf(h: Harness, agentId: string): RunState[] {
  const states: RunState[] = [];
  for (const event of h.events) {
    if (event.agentId === agentId && states.at(-1) !== event.state) states.push(event.state);
  }
  return states;
}

const recordsOf = (h: Harness, agentId: string) => h.records.filter((record) => record.agentId === agentId);

const active = (h: Harness) => h.registry.list().filter((view) => view.state === 'starting' || view.state === 'running').length;

function entry(data: Partial<SubagentRunRecord> & { agentId: string; status: SubagentRunRecord['status'] }) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      type: 'session',
      description: `restored ${data.agentId}`,
      background: false,
      sessionFile: existingFile(join(SESSIONS, `${data.agentId}.jsonl`)),
      model: 'stub/model',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turns: 1,
      startedAt: 1_000,
      ...data,
    },
  };
}

describe('agent ids', () => {
  it('default ids are six lowercase hex characters and unique', async () => {
    const h = harness({ maxConcurrent: 1 });
    const ids = Array.from({ length: 20 }, () => h.registry.start({ type: 'hang', description: 'id', prompt: 'p' }).agentId);
    for (const id of ids) assert.match(id, /^[0-9a-f]{6}$/);
    assert.equal(new Set(ids).size, ids.length);
    await h.registry.shutdown();
  });

  it('skips a generated id that is already taken', async () => {
    const sequence = ['aaaaaa', 'aaaaaa', 'bbbbbb'];
    const h = harness({ createAgentId: () => sequence.shift() ?? 'zzzzzz' });
    const first = h.registry.start({ type: 'normal', description: 'one', prompt: 'p' });
    const second = h.registry.start({ type: 'normal', description: 'two', prompt: 'p' });
    assert.equal(first.agentId, 'aaaaaa');
    assert.equal(second.agentId, 'bbbbbb');
    await waitForTerminal(h, 'aaaaaa');
    await waitForTerminal(h, 'bbbbbb');
    await waitNoProcess(h);
  });

  it('never reuses the id of a restored run', () => {
    const sequence = ['cccccc', 'dddddd'];
    const h = harness({ createAgentId: () => sequence.shift() ?? 'zzzzzz' });
    h.registry.restore([entry({ agentId: 'cccccc', status: 'completed', endedAt: 2_000 })]);
    const started = h.registry.start({ type: 'hang', description: 'new', prompt: 'p', background: true });
    assert.equal(started.agentId, 'dddddd');
    return h.registry.shutdown();
  });
});

describe('concurrency queue', () => {
  it('runs beyond maxConcurrent stay queued and start in order as slots free', async () => {
    const h = harness({ maxConcurrent: 2 });
    const ids = [1, 2, 3, 4].map((n) => h.registry.start({ type: 'hang', description: `run ${n}`, prompt: 'p' }).agentId);
    await waitForState(h, ids[0], 'running');
    await waitForState(h, ids[1], 'running');
    assert.equal(state(h, ids[2]), 'queued');
    assert.equal(state(h, ids[3]), 'queued');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      ids.slice(0, 2),
    );

    assert.equal(await h.registry.stop(ids[1]), 'stopped');
    await waitForState(h, ids[2], 'running');
    assert.equal(state(h, ids[3]), 'queued');

    assert.equal(await h.registry.stop(ids[0]), 'stopped');
    await waitForState(h, ids[3], 'running');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      ids,
    );
    await h.registry.shutdown();
    await waitNoProcess(h);
  });

  it('never has more than maxConcurrent runs starting or running', async () => {
    const h = harness({ maxConcurrent: 2, stubOptions: { eventDelayMs: 10 } });
    let peak = 0;
    h.registry.subscribe(() => {
      peak = Math.max(peak, active(h));
    });
    const ids = [1, 2, 3, 4, 5].map((n) => h.registry.start({ type: 'normal', description: `run ${n}`, prompt: 'p' }).agentId);
    for (const id of ids) await waitForTerminal(h, id);
    assert.equal(peak, 2);
    for (const id of ids) assert.equal(state(h, id), 'completed');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      ids,
    );
    await waitNoProcess(h);
  });

  it('a failed run frees its slot', async () => {
    const h = harness({ maxConcurrent: 1 });
    const failing = h.registry.start({ type: 'early-exit', description: 'fails', prompt: 'p' }).agentId;
    const next = h.registry.start({ type: 'normal', description: 'next', prompt: 'p' }).agentId;
    assert.equal(state(h, next), 'queued');
    await waitForTerminal(h, next);
    assert.equal(state(h, failing), 'failed');
    assert.equal(state(h, next), 'completed');
    await waitNoProcess(h);
  });

  it('stopping a queued run never spawns it', async () => {
    const h = harness({ maxConcurrent: 1 });
    const first = h.registry.start({ type: 'hang', description: 'first', prompt: 'p' }).agentId;
    const queued = h.registry.start({ type: 'normal', description: 'queued', prompt: 'p' }).agentId;
    const last = h.registry.start({ type: 'normal', description: 'last', prompt: 'p' }).agentId;
    assert.equal(await h.registry.stop(queued), 'stopped');
    assert.equal(state(h, queued), 'stopped');
    await h.registry.stop(first);
    await waitForTerminal(h, last);
    assert.equal(state(h, last), 'completed');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      [first, last],
    );
    assert.equal(state(h, queued), 'stopped');
    await waitNoProcess(h);
  });

  it('stopped queued runs take no slot from the runs queued after them', async () => {
    const h = harness({ maxConcurrent: 2 });
    const ids = [1, 2, 3, 4, 5, 6].map((n) => h.registry.start({ type: 'hang', description: `run ${n}`, prompt: 'p' }).agentId);
    await waitForState(h, ids[0], 'running');
    await waitForState(h, ids[1], 'running');
    assert.equal(await h.registry.stop(ids[2]), 'stopped');
    assert.equal(await h.registry.stop(ids[4]), 'stopped');

    assert.equal(await h.registry.stop(ids[0]), 'stopped');
    await waitForState(h, ids[3], 'running');
    assert.equal(state(h, ids[5]), 'queued');
    assert.equal(await h.registry.stop(ids[1]), 'stopped');
    await waitForState(h, ids[5], 'running');
    assert.equal(active(h), 2);

    const late = h.registry.start({ type: 'hang', description: 'late', prompt: 'p' }).agentId;
    assert.equal(state(h, late), 'queued');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      [ids[0], ids[1], ids[3], ids[5]],
    );
    await h.registry.shutdown();
    await waitNoProcess(h);
  });

  it('frees the slot of a run stopped while starting and of a run that fails', async () => {
    const h = harness({ maxConcurrent: 1 });
    const starting = h.registry.start({ type: 'hang', description: 'starting', prompt: 'p' }).agentId;
    const failing = h.registry.start({ type: 'early-exit', description: 'fails', prompt: 'p' }).agentId;
    const last = h.registry.start({ type: 'normal', description: 'last', prompt: 'p' }).agentId;
    assert.equal(state(h, starting), 'starting');
    assert.equal(await h.registry.stop(starting), 'stopped');
    await waitForTerminal(h, failing);
    assert.equal(state(h, failing), 'failed');
    await waitForTerminal(h, last);
    assert.equal(state(h, last), 'completed');
    assert.equal(active(h), 0);
    await waitNoProcess(h);
  });

  it('a resume waits for a slot like a new run and takes one when it starts', async () => {
    const h = harness({ maxConcurrent: 1 });
    h.registry.restore([entry({ agentId: 'aaaaaa', status: 'completed', endedAt: 2_000 })]);
    const blocker = h.registry.start({ type: 'hang', description: 'blocker', prompt: 'p' }).agentId;
    await waitForState(h, blocker, 'running');
    h.registry.resume('aaaaaa', 'again', { background: true });
    assert.equal(state(h, 'aaaaaa'), 'queued');
    assert.equal(await h.registry.stop(blocker), 'stopped');
    await waitForTerminal(h, 'aaaaaa');
    assert.equal(state(h, 'aaaaaa'), 'completed');

    const next = h.registry.start({ type: 'hang', description: 'next', prompt: 'p' }).agentId;
    await waitForState(h, next, 'running');
    h.registry.resume('aaaaaa', 'once more', { background: true });
    assert.equal(state(h, 'aaaaaa'), 'queued');
    assert.equal(await h.registry.stop('aaaaaa'), 'stopped');
    assert.equal(await h.registry.stop(next), 'stopped');
    const after = h.registry.start({ type: 'normal', description: 'after', prompt: 'p' }).agentId;
    await waitForTerminal(h, after);
    assert.equal(state(h, after), 'completed');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      [blocker, 'aaaaaa', next, after],
    );
    await waitNoProcess(h);
  });

  it('keeps order and slots when a listener stops a run as it starts', async () => {
    const sequence = ['aaaaaa', 'bbbbbb', 'cccccc'];
    const h = harness({ maxConcurrent: 1, createAgentId: () => sequence.shift()! });
    let peak = 0;
    let target: string | undefined = 'aaaaaa';
    h.registry.subscribe((view) => {
      peak = Math.max(peak, active(h));
      if (view.agentId === target && view.state === 'starting') {
        target = undefined;
        void h.registry.stop(view.agentId);
      }
    });
    const ids = [1, 2, 3].map((n) => h.registry.start({ type: 'normal', description: `run ${n}`, prompt: 'p' }).agentId);
    for (const id of ids) await waitForTerminal(h, id);
    assert.deepEqual(
      ids.map((id) => state(h, id)),
      ['stopped', 'completed', 'completed'],
    );
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId).filter((id) => id !== 'aaaaaa'),
      ['bbbbbb', 'cccccc'],
    );
    assert.equal(peak, 1);
    assert.equal(active(h), 0);
    await waitNoProcess(h);
  });

  it('queues a resume made by a listener behind the runs already queued', async () => {
    const sequence = ['aaaaaa', 'bbbbbb', 'cccccc'];
    const h = harness({ maxConcurrent: 1, createAgentId: () => sequence.shift()! });
    let peak = 0;
    let resumed = false;
    h.registry.subscribe((view) => {
      peak = Math.max(peak, active(h));
      if (view.agentId === 'aaaaaa' && view.state === 'completed' && !resumed) {
        resumed = true;
        h.registry.resume('aaaaaa', 'again', { background: true });
        assert.equal(h.registry.get('aaaaaa')?.state, 'queued');
      }
    });
    h.registry.start({ type: 'session', description: 'first', prompt: 'p' });
    h.registry.start({ type: 'normal', description: 'second', prompt: 'p' });
    h.registry.start({ type: 'normal', description: 'third', prompt: 'p' });
    await waitFor(() => resumed && h.launches.length === 4 && TERMINAL.includes(state(h, 'aaaaaa') as RunState), 'the resume to end');
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      ['aaaaaa', 'bbbbbb', 'cccccc', 'aaaaaa'],
    );
    assert.deepEqual(
      ['aaaaaa', 'bbbbbb', 'cccccc'].map((id) => state(h, id)),
      ['completed', 'completed', 'completed'],
    );
    assert.equal(peak, 1);
    await waitNoProcess(h);
  });

  it('keeps a genuine U+FFFD that ends the retained final answer', async () => {
    const retained = 2 * MAX_OUTPUT_BYTES;
    const finalText = `${'a'.repeat(retained - 3)}\uFFFDbcd`;
    const h = harness({ stubOptions: { finalText } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'fffd', prompt: 'p' });
    const outcome = await h.registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.finalText, `${'a'.repeat(retained - 3)}\uFFFD`);
    await waitNoProcess(h);
  });
});

describe('change events', () => {
  it('emits on add, synchronously, and on every state change', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'events', prompt: 'p' });
    assert.ok(
      h.events.some((event) => event.agentId === agentId),
      'no event for the added run',
    );
    await waitForTerminal(h, agentId);
    const states = statesOf(h, agentId);
    assert.deepEqual(
      states.filter((s) => s !== 'queued'),
      ['starting', 'running', 'completed'],
    );
    assert.equal(h.events.at(-1)?.state, 'completed');
    await waitNoProcess(h);
  });

  it('emits for a queued run that is stopped', async () => {
    const h = harness({ maxConcurrent: 1 });
    const first = h.registry.start({ type: 'hang', description: 'first', prompt: 'p' }).agentId;
    const queued = h.registry.start({ type: 'normal', description: 'queued', prompt: 'p' }).agentId;
    assert.deepEqual(statesOf(h, queued), ['queued']);
    await h.registry.stop(queued);
    assert.deepEqual(statesOf(h, queued), ['queued', 'stopped']);
    await h.registry.stop(first);
    await waitNoProcess(h);
  });

  it('an unsubscribed listener receives nothing more', async () => {
    const h = harness();
    let calls = 0;
    const unsubscribe = h.registry.subscribe(() => calls++);
    unsubscribe();
    const { agentId } = h.registry.start({ type: 'normal', description: 'quiet', prompt: 'p' });
    await waitForTerminal(h, agentId);
    assert.equal(calls, 0);
    await waitNoProcess(h);
  });
});

describe('listing', () => {
  it('lists runs in a stable order with their state', async () => {
    const h = harness({ maxConcurrent: 1 });
    h.registry.restore([
      entry({ agentId: 'r00001', status: 'completed', endedAt: 2_000 }),
      entry({ agentId: 'r00002', status: 'failed', endedAt: 2_000 }),
    ]);
    const slow = h.registry.start({ type: 'hang', description: 'slow', prompt: 'p' }).agentId;
    const fast = h.registry.start({ type: 'normal', description: 'fast', prompt: 'p', background: true }).agentId;
    const order = () => h.registry.list().map((view) => view.agentId);
    assert.deepEqual(order(), ['r00001', 'r00002', slow, fast]);
    await h.registry.stop(slow);
    await waitForTerminal(h, fast);
    assert.deepEqual(order(), ['r00001', 'r00002', slow, fast]);
    const views = h.registry.list();
    assert.deepEqual(
      views.map((view) => [view.state, view.type, view.description, view.background]),
      [
        ['completed', 'session', 'restored r00001', false],
        ['failed', 'session', 'restored r00002', false],
        ['stopped', 'hang', 'slow', false],
        ['completed', 'normal', 'fast', true],
      ],
    );
    await waitNoProcess(h);
  });

  it('a view carries the context tokens of the last assistant message and the context window of the model', async () => {
    const h = harness({ stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 200_000 } } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'measured', prompt: 'p' });
    assert.equal(h.registry.get(agentId)?.contextTokens, undefined);
    assert.equal(h.registry.get(agentId)?.contextWindow, undefined);
    await waitForTerminal(h, agentId);
    const view = h.registry.get(agentId);
    assert.equal(view?.state, 'completed');
    assert.equal(view?.contextTokens, 15);
    assert.equal(view?.contextTokens, view?.transcript.contextTokens);
    assert.equal(view?.contextWindow, 200_000);
    assert.equal(h.registry.list()[0]?.contextTokens, 15);
    assert.equal(h.registry.list()[0]?.contextWindow, 200_000);
    const running = h.events.filter((event) => event.agentId === agentId && event.state === 'running');
    assert.ok(running.length > 0 && running.every((event) => event.contextWindow === 200_000), 'running events carry the context window');
    assert.equal(h.events.at(-1)?.contextTokens, 15);
    await waitNoProcess(h);
  });

  it('a view shows the model the child reports when the run was started without a model', async () => {
    const h = harness({ stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 200_000 } } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'default model', prompt: 'p' });
    await waitForTerminal(h, agentId);
    const view = h.registry.get(agentId);
    assert.equal(view?.state, 'completed');
    assert.equal(view?.displayModel, 'stub-model');
    assert.equal(view?.model, undefined, 'the override field stays unset');
    assert.equal(h.registry.list()[0]?.displayModel, 'stub-model');
    const running = h.events.filter((event) => event.agentId === agentId && event.state === 'running');
    assert.ok(
      running.length > 0 && running.every((event) => event.displayModel === 'stub-model'),
      'running events carry the reported model',
    );
    await waitNoProcess(h);
  });

  it('a view shows the model override before the child reports its model', async () => {
    const h = harness({ stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 200_000 } } });
    const started = h.registry.start({ type: 'normal', description: 'override', prompt: 'p', model: 'override-model' });
    assert.equal(started.model, 'override-model');
    assert.equal(started.displayModel, 'override-model');
    assert.equal(h.registry.get(started.agentId)?.displayModel, 'override-model');
    await waitForTerminal(h, started.agentId);
    assert.equal(h.registry.get(started.agentId)?.model, 'override-model');
    await waitNoProcess(h);
  });

  it('a view has no context window when the child reports no model', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'measured', prompt: 'p' });
    await waitForTerminal(h, agentId);
    assert.equal(h.registry.get(agentId)?.contextTokens, 15);
    assert.equal(h.registry.get(agentId)?.contextWindow, undefined);
    await waitNoProcess(h);
  });

  it('get returns undefined for an unknown id', () => {
    const h = harness();
    assert.equal(h.registry.get('ffffff'), undefined);
  });
});

describe('persistence records', () => {
  it('writes one record at start and one at the terminal state', async () => {
    const h = harness();
    const { agentId } = h.registry.start({
      type: 'session',
      description: 'persisted',
      prompt: 'do it',
      model: 'stub/model',
    });
    const outcome = await h.registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    await waitNoProcess(h);
    await sleep(50);

    const records = recordsOf(h, agentId);
    assert.equal(records.length, 2);
    const [start, end] = records;
    assert.equal(start.agentId, agentId);
    assert.equal(start.type, 'session');
    assert.equal(start.description, 'persisted');
    assert.equal(start.background, false);
    assert.equal(start.model, 'stub/model');
    assert.ok(!TERMINAL.includes(start.status as RunState), `start status ${start.status}`);

    assert.equal(end.agentId, agentId);
    assert.equal(end.type, 'session');
    assert.equal(end.description, 'persisted');
    assert.equal(end.background, false);
    assert.equal(end.model, 'stub/model');
    assert.equal(end.status, 'completed');
    assert.equal(end.sessionFile, h.sessionFile(agentId));
    assert.equal(end.turns, 1);
    assert.equal(end.usage.input, 7);
    assert.equal(end.usage.output, 3);
    assert.equal(typeof end.startedAt, 'number');
    assert.equal(typeof end.endedAt, 'number');
    assert.ok((end.endedAt as number) >= (end.startedAt as number));
  });

  it('keeps the record format: no context tokens and no context window are persisted', async () => {
    const h = harness({ stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 200_000 } } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'persisted', prompt: 'do it', model: 'stub/model' });
    await h.registry.wait(agentId);
    await waitNoProcess(h);
    await sleep(50);
    const records = recordsOf(h, agentId);
    assert.equal(records.length, 2);
    for (const record of records) {
      assert.deepEqual(
        Object.keys(record).filter((key) => /context/i.test(key)),
        [],
      );
    }
    assert.deepEqual(Object.keys(records[1]!).sort(), [
      'agentId',
      'background',
      'description',
      'endedAt',
      'model',
      'observedModel',
      'sessionFile',
      'startedAt',
      'status',
      'turns',
      'type',
      'usage',
    ]);
  });

  it('keeps the record format without observedModel when the child reports no model', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'persisted', prompt: 'do it', model: 'stub/model' });
    await h.registry.wait(agentId);
    await waitNoProcess(h);
    await sleep(50);
    const records = recordsOf(h, agentId);
    assert.equal(records.length, 2);
    assert.deepEqual(Object.keys(records[1]!).sort(), [
      'agentId',
      'background',
      'description',
      'endedAt',
      'model',
      'sessionFile',
      'startedAt',
      'status',
      'turns',
      'type',
      'usage',
    ]);
  });

  it('persists the resolved model provider next to the model when the start has one', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'persisted', prompt: 'do it', model: 'p/x/y', modelProvider: 'p' });
    await h.registry.wait(agentId);
    await waitNoProcess(h);
    await sleep(50);
    const records = recordsOf(h, agentId);
    assert.equal(records.length, 2);
    for (const record of records) {
      assert.equal(record.model, 'p/x/y');
      assert.equal(record.modelProvider, 'p');
    }
  });

  it('records a failed run as failed', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'early-exit', description: 'fails', prompt: 'p' });
    await waitForTerminal(h, agentId);
    await waitNoProcess(h);
    const records = recordsOf(h, agentId);
    assert.equal(records.filter((record) => TERMINAL.includes(record.status as RunState)).length, 1);
    assert.equal(records.at(-1)?.status, 'failed');
  });

  it('records a stopped queued run with one terminal record', async () => {
    const h = harness({ maxConcurrent: 1 });
    const first = h.registry.start({ type: 'hang', description: 'first', prompt: 'p' }).agentId;
    const queued = h.registry.start({ type: 'normal', description: 'queued', prompt: 'p' }).agentId;
    await h.registry.stop(queued);
    const records = recordsOf(h, queued);
    assert.ok(records.length <= 2);
    assert.equal(records.filter((record) => TERMINAL.includes(record.status as RunState)).length, 1);
    assert.equal(records.at(-1)?.status, 'stopped');
    await h.registry.stop(first);
    await waitNoProcess(h);
  });
});

describe('restore', () => {
  it('rebuilds runs from entries: start without terminal becomes interrupted', () => {
    const h = harness();
    h.registry.restore([
      { type: 'message', id: 'x' },
      { type: 'custom', customType: 'other-extension', data: { agentId: 'eeeeee', status: 'completed' } },
      entry({ agentId: 'aaaaaa', status: 'running' }),
      entry({ agentId: 'bbbbbb', status: 'running' }),
      entry({ agentId: 'bbbbbb', status: 'completed', endedAt: 2_000 }),
      entry({ agentId: 'cccccc', status: 'queued' }),
      entry({ agentId: 'cccccc', status: 'stopped', endedAt: 2_000 }),
      entry({ agentId: 'dddddd', status: 'running', background: true, type: 'explore', description: 'Find auth code' }),
      entry({ agentId: 'dddddd', status: 'failed', background: true, type: 'explore', description: 'Find auth code', endedAt: 3_000 }),
      entry({ agentId: 'ffffff', status: 'interrupted', endedAt: 2_000 }),
    ]);
    const views = h.registry.list();
    assert.deepEqual(
      views.map((view) => [view.agentId, view.state]),
      [
        ['aaaaaa', 'interrupted'],
        ['bbbbbb', 'completed'],
        ['cccccc', 'stopped'],
        ['dddddd', 'failed'],
        ['ffffff', 'interrupted'],
      ],
    );
    const restored = h.registry.get('dddddd');
    assert.equal(restored?.type, 'explore');
    assert.equal(restored?.description, 'Find auth code');
    assert.equal(restored?.background, true);
    assert.equal(restored?.sessionFile, join(SESSIONS, 'dddddd.jsonl'));
    for (const view of views) {
      assert.equal(view.contextTokens, undefined, `${view.agentId} context tokens`);
      assert.equal(view.contextWindow, undefined, `${view.agentId} context window`);
    }
    assert.equal(h.launches.length, 0);
    assert.equal(h.pids.length, 0);
  });

  it('the latest record of a resumed run wins', () => {
    const h = harness();
    h.registry.restore([
      entry({ agentId: 'aaaaaa', status: 'running' }),
      entry({ agentId: 'aaaaaa', status: 'completed', endedAt: 2_000 }),
      entry({ agentId: 'aaaaaa', status: 'running', startedAt: 3_000 }),
    ]);
    assert.deepEqual(
      h.registry.list().map((view) => [view.agentId, view.state]),
      [['aaaaaa', 'interrupted']],
    );
  });

  it('a restored run resumes with sendMessage from its session file', async () => {
    const h = harness();
    h.registry.restore([
      entry({ agentId: 'aaaaaa', status: 'running' }),
      entry({ agentId: 'aaaaaa', status: 'completed', endedAt: 2_000 }),
    ]);
    await h.registry.sendMessage('aaaaaa', 'one more thing');
    const outcome = await h.registry.wait('aaaaaa');
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.agentId, 'aaaaaa');
    assert.equal(outcome.summary.status, 'completed');
    assert.equal(outcome.summary.finalText, 'answer: one more thing');
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0].agentId, 'aaaaaa');
    assert.equal(h.launches[0].input.resumeSessionFile, join(SESSIONS, 'aaaaaa.jsonl'));
    assert.equal(h.registry.list().length, 1);
    assert.equal(recordsOf(h, 'aaaaaa').at(-1)?.status, 'completed');
    await waitNoProcess(h);
  });

  it('an interrupted run resumes in the background and notifies once', async () => {
    const h = harness();
    h.registry.restore([entry({ agentId: 'aaaaaa', status: 'running' })]);
    assert.equal(state(h, 'aaaaaa'), 'interrupted');
    await h.registry.sendMessage('aaaaaa', 'continue', { background: true });
    await waitForTerminal(h, 'aaaaaa');
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.launches[0].input.resumeSessionFile, join(SESSIONS, 'aaaaaa.jsonl'));
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.agentId, 'aaaaaa');
    assert.equal(h.notifications[0].summary.finalText, 'answer: continue');
  });
});

describe('foreground waiter', () => {
  it('gets the terminal outcome and no notification is sent', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'Find auth code', prompt: 'p' });
    const outcome = await h.registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.agentId, agentId);
    assert.equal(outcome.summary.type, 'normal');
    assert.equal(outcome.summary.description, 'Find auth code');
    assert.equal(outcome.summary.status, 'completed');
    assert.equal(outcome.summary.finalText, 'stub final answer');
    assert.equal(outcome.summary.turns, 2);
    assert.equal(outcome.summary.tokens, 30);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('gets the failure reason of a failed run', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'early-exit', description: 'fails', prompt: 'p' });
    const outcome = await h.registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'failed');
    assert.ok(outcome.summary.reason);
    assert.match(outcome.summary.stderrTail ?? '', /model not found/);
    await waitNoProcess(h);
  });

  it('an aborted signal stops the run and returns the stopped outcome', async () => {
    const h = harness();
    const controller = new AbortController();
    const { agentId } = h.registry.start({ type: 'hang', description: 'esc', prompt: 'p' });
    await waitForState(h, agentId, 'running');
    const waiting = h.registry.wait(agentId, { signal: controller.signal });
    controller.abort();
    const outcome = await waiting;
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'stopped');
    assert.equal(state(h, agentId), 'stopped');
    await waitNoProcess(h);
    assert.equal(h.notifications.length, 0);
  });

  it('a signal aborted before waiting stops the run', async () => {
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const { agentId } = h.registry.start({ type: 'hang', description: 'esc', prompt: 'p' });
    const outcome = await h.registry.wait(agentId, { signal: controller.signal });
    assert.equal(outcome.kind, 'terminal');
    assert.equal(state(h, agentId), 'stopped');
    await waitNoProcess(h);
  });

  it('a background run hands no outcome to a waiter', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'bg', prompt: 'p', background: true });
    assert.deepEqual(await h.registry.wait(agentId), { kind: 'background' });
    await h.registry.shutdown();
  });
});

describe('background notifications', () => {
  it('a background run that ends notifies exactly once with the notification text', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'Find auth code', prompt: 'p', background: true });
    assert.equal(h.registry.get(agentId)?.background, true);
    await waitForTerminal(h, agentId);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 1);
    const [{ content, summary }] = h.notifications;
    assert.equal(summary.agentId, agentId);
    assert.equal(summary.type, 'normal');
    assert.equal(summary.description, 'Find auth code');
    assert.equal(summary.status, 'completed');
    assert.equal(summary.finalText, 'stub final answer');
    assert.equal(summary.turns, 2);
    assert.equal(content, formatNotification(summary));
  });

  it('a failed background run notifies with its status', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'early-exit', description: 'fails', prompt: 'p', background: true });
    await waitForTerminal(h, agentId);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.status, 'failed');
  });

  it('is not delivered, and nothing is persisted, once the runtime is no longer current', async () => {
    let current = true;
    const h = harness({ isCurrent: () => current, stubOptions: { eventDelayMs: 30 } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'stale', prompt: 'p', background: true });
    await waitForState(h, agentId, 'running');
    const recorded = h.records.length;
    current = false;
    await waitForTerminal(h, agentId);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
    assert.equal(h.records.length, recorded);
  });

  it('is not delivered after shutdown', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'bg', prompt: 'p', background: true });
    await waitForState(h, agentId, 'running');
    await h.registry.shutdown();
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });
});

describe('move to background', () => {
  async function assertNotifiedOnce(h: Harness, agentId: string): Promise<void> {
    await waitForTerminal(h, agentId);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].summary.agentId, agentId);
    assert.equal(h.registry.get(agentId)?.background, true);
    assert.equal(recordsOf(h, agentId).at(-1)?.background, true);
  }

  it('while queued: the waiter gets background, the end is notified', async () => {
    const h = harness({ maxConcurrent: 1 });
    const blocker = h.registry.start({ type: 'hang', description: 'blocker', prompt: 'p' }).agentId;
    const { agentId } = h.registry.start({ type: 'normal', description: 'queued', prompt: 'p' });
    const waiting = h.registry.wait(agentId);
    assert.equal(state(h, agentId), 'queued');
    assert.equal(h.registry.moveToBackground(agentId), true);
    assert.deepEqual(await waiting, { kind: 'background' });
    await h.registry.stop(blocker);
    await assertNotifiedOnce(h, agentId);
  });

  it('while starting: the waiter gets background, the end is notified', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'starting', prompt: 'p' });
    const waiting = h.registry.wait(agentId);
    assert.equal(state(h, agentId), 'starting');
    assert.equal(h.registry.moveToBackground(agentId), true);
    assert.deepEqual(await waiting, { kind: 'background' });
    await assertNotifiedOnce(h, agentId);
  });

  it('while running: the waiter gets background, the end is notified', async () => {
    const h = harness({ stubOptions: { eventDelayMs: 30 } });
    const { agentId } = h.registry.start({ type: 'normal', description: 'running', prompt: 'p' });
    const waiting = h.registry.wait(agentId);
    await waitForState(h, agentId, 'running');
    assert.equal(h.registry.moveToBackground(agentId), true);
    assert.deepEqual(await waiting, { kind: 'background' });
    await assertNotifiedOnce(h, agentId);
  });

  it('when already terminal: the waiter keeps the outcome, nothing is notified', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'done', prompt: 'p' });
    const outcome = await h.registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    assert.equal(h.registry.moveToBackground(agentId), false);
    assert.equal(h.registry.get(agentId)?.background, false);
    await waitNoProcess(h);
    await sleep(50);
    assert.equal(h.notifications.length, 0);
  });

  it('emits a change event with the background flag', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'flag', prompt: 'p' });
    await waitForState(h, agentId, 'running');
    h.registry.moveToBackground(agentId);
    assert.equal(h.events.at(-1)?.agentId, agentId);
    assert.equal(h.events.at(-1)?.background, true);
    await h.registry.shutdown();
  });

  it('an unknown id is not moved', () => {
    const h = harness();
    assert.equal(h.registry.moveToBackground('ffffff'), false);
  });
});

describe('stop', () => {
  it('double stop is safe: one terminal state, one terminal record', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'twice', prompt: 'p' });
    await waitForState(h, agentId, 'running');
    const results = await Promise.all([h.registry.stop(agentId), h.registry.stop(agentId)]);
    assert.deepEqual(results, ['stopped', 'stopped']);
    assert.equal(await h.registry.stop(agentId), 'stopped');
    await waitNoProcess(h);
    const terminalRecords = recordsOf(h, agentId).filter((record) => TERMINAL.includes(record.status as RunState));
    assert.equal(terminalRecords.length, 1);
    assert.equal(statesOf(h, agentId).filter((s) => TERMINAL.includes(s)).length, 1);
  });

  it('stop while starting ends the run and leaves no process', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'early stop', prompt: 'p' });
    assert.equal(state(h, agentId), 'starting');
    assert.equal(await h.registry.stop(agentId), 'stopped');
    await waitNoProcess(h);
  });

  it('stop of a terminal run returns its state and changes nothing', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'normal', description: 'done', prompt: 'p' });
    await h.registry.wait(agentId);
    const records = h.records.length;
    assert.equal(await h.registry.stop(agentId), 'completed');
    assert.equal(state(h, agentId), 'completed');
    assert.equal(h.records.length, records);
    await waitNoProcess(h);
  });
});

describe('shutdown', () => {
  it('stops every run, queued included, leaves no process, and persists interrupted', async () => {
    const h = harness({ maxConcurrent: 2 });
    const done = h.registry.start({ type: 'normal', description: 'done', prompt: 'p' }).agentId;
    await h.registry.wait(done);
    const running = [1, 2].map((n) => h.registry.start({ type: 'hang', description: `run ${n}`, prompt: 'p', background: true }).agentId);
    const queued = h.registry.start({ type: 'normal', description: 'queued', prompt: 'p' }).agentId;
    for (const id of running) await waitForState(h, id, 'running');
    assert.equal(state(h, queued), 'queued');

    await h.registry.shutdown();
    for (const pid of h.pids) assert.equal(isAlive(pid), false, `pid ${pid} is still alive`);
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      [done, ...running],
    );
    for (const id of [...running, queued]) {
      assert.ok(TERMINAL.includes(state(h, id) as RunState), `${id} is ${state(h, id)}`);
      assert.equal(recordsOf(h, id).at(-1)?.status, 'interrupted');
    }
    assert.equal(recordsOf(h, done).at(-1)?.status, 'completed');
    const records = h.records.length;
    await sleep(100);
    assert.equal(h.records.length, records);
    assert.equal(h.notifications.length, 0);
    assert.equal(h.launches.length, 3);
  });

  it('escalates a child that ignores abort, stdin close, and SIGTERM within the escalation timeouts', async () => {
    const h = harness({
      stubOptions: { ignoreStdinClose: true, ignoreSigterm: true },
      runDefaults: { abortGraceMs: 150, stdinCloseGraceMs: 100, sigtermGraceMs: 200 },
    });
    const { agentId } = h.registry.start({ type: 'ignore-abort', description: 'stubborn', prompt: 'p' });
    await waitForState(h, agentId, 'running');
    const startedAt = Date.now();
    await h.registry.shutdown();
    assert.ok(Date.now() - startedAt < 2_000, `shutdown took ${Date.now() - startedAt} ms`);
    for (const pid of h.pids) assert.equal(isAlive(pid), false, `pid ${pid} is still alive`);
  });

  it('a second shutdown is a no-op', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'hang', description: 'once', prompt: 'p' });
    await waitForState(h, agentId, 'running');
    await Promise.all([h.registry.shutdown(), h.registry.shutdown()]);
    const records = h.records.length;
    await h.registry.shutdown();
    assert.equal(h.records.length, records);
    assert.equal(recordsOf(h, agentId).filter((record) => record.status === 'interrupted').length, 1);
    for (const pid of h.pids) assert.equal(isAlive(pid), false);
  });
});
