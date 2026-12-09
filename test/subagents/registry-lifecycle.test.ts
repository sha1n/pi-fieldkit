import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_OUTPUT_BYTES, formatRunResult } from '../../extensions/subagents/output.ts';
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
import { waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CHILD = join(import.meta.dirname, 'fixtures', 'session-child.mjs');
const TURNS_CHILD = join(import.meta.dirname, 'fixtures', 'turns-child.mjs');
const TERMINAL: readonly RunState[] = ['completed', 'failed', 'stopped', 'interrupted'];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
/** The session directory of every harness, at its real path: a resume checks it with symbolic links resolved. */
const SESSIONS = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-')));
tempDirs.push(SESSIONS);
const registries: Registry[] = [];

after(async () => {
  // Bounded: a stranded run (the defects under test) may never close.
  await Promise.allSettled(
    registries.map((registry) =>
      within(
        Promise.resolve().then(() => registry.shutdown()),
        'shutdown',
        2_000,
      ),
    ),
  );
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
  const dir = mkdtempSync(join(tmpdir(), 'registry-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

function within<T>(promise: Promise<T>, what: string, timeoutMs = 3_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The run `type` selects the child: `session` is session-child.mjs, `turns` is
 * turns-child.mjs, any other type is a stub-child.mjs scenario of the same name.
 */
interface HarnessOptions {
  maxConcurrent?: number;
  /** STUB_OPTIONS per run type. */
  childOptions?: Record<string, Record<string, unknown>>;
  /** Returned by every launch as `maxTurns`, the definition's cap. */
  specMaxTurns?: number;
  appendEntry?: (data: SubagentRunRecord) => void;
  notify?: (notification: Notification) => void;
  runDefaults?: Partial<RegistryOptions['runDefaults']>;
}

interface Harness {
  registry: Registry;
  records: SubagentRunRecord[];
  notifications: Notification[];
  launches: Array<{ agentId: string; input: LaunchInput }>;
  pids: number[];
  sessionFile: (agentId: string) => string;
}

function harness(options: HarnessOptions = {}): Harness {
  const dir = tempDir();
  const records: SubagentRunRecord[] = [];
  const notifications: Notification[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const pids: number[] = [];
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
        const script = type === 'session' ? [SESSION_CHILD] : type === 'turns' ? [TURNS_CHILD] : [STUB, '--scenario', type];
        const stubOptions = { sessionFile: sessionFile(agentId), ...options.childOptions?.[type] };
        return {
          command: process.execPath,
          args: script,
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify(stubOptions) },
          maxTurns: options.specMaxTurns,
        };
      },
    }),
    runDefaults: {
      spawn,
      systemPromptDir: dir,
      sessionDir: SESSIONS,
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
      ...options.runDefaults,
    },
    appendEntry: (customType, data) => {
      assert.equal(customType, SUBAGENT_RUN_ENTRY);
      records.push(structuredClone(data));
      options.appendEntry?.(data);
    },
    notify: (notification) => {
      notifications.push(notification);
      options.notify?.(notification);
    },
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, records, notifications, launches, pids, sessionFile };
}

const state = (h: Harness, agentId: string) => h.registry.get(agentId)?.state;
const isTerminal = (value: RunState | undefined) => TERMINAL.includes(value as RunState);
const waitForState = (h: Harness, agentId: string, wanted: RunState) => waitFor(() => state(h, agentId) === wanted, `${agentId} ${wanted}`);
const waitForTerminal = (h: Harness, agentId: string) => waitFor(() => isTerminal(state(h, agentId)), `${agentId} terminal`);
const waitNoProcess = (h: Harness) => waitFor(() => h.pids.every((pid) => !isAlive(pid)), 'no child process');
const active = (h: Harness) => h.registry.list().filter((view) => view.state === 'starting' || view.state === 'running').length;
const asEntries = (records: readonly SubagentRunRecord[]) =>
  records.map((data) => ({ type: 'custom', customType: SUBAGENT_RUN_ENTRY, data: structuredClone(data) }));

describe('resumes share the capacity queue', () => {
  it('a resume at capacity waits behind earlier queued runs and never exceeds maxConcurrent', async () => {
    const h = harness({ maxConcurrent: 1 });
    let maxActive = 0;
    h.registry.subscribe(() => (maxActive = Math.max(maxActive, active(h))));
    const resumed = h.registry.start({ type: 'session', description: 'resumed later', prompt: 'p' }).agentId;
    await within(h.registry.wait(resumed), 'first run');
    const blocker = h.registry.start({ type: 'turns', description: 'holds the slot', prompt: 'p' }).agentId;
    await waitForState(h, blocker, 'running');
    const queued = h.registry.start({ type: 'session', description: 'queued first', prompt: 'p' }).agentId;
    assert.equal(state(h, queued), 'queued');

    const resume = h.registry.sendMessage(resumed, 'more');
    resume.catch(() => {});
    assert.ok(active(h) <= 1, `active runs after the resume request: ${active(h)}`);

    await h.registry.stop(blocker);
    await within(resume, 'resume delivered');
    await waitForTerminal(h, queued);
    await waitForTerminal(h, resumed);
    assert.ok(maxActive <= 1, `max active runs: ${maxActive}`);
    assert.deepEqual(
      h.launches.map((launch) => launch.agentId),
      [resumed, blocker, queued, resumed],
    );
    await waitNoProcess(h);
  });
});

describe('observer failures do not strand runs', () => {
  it('a throwing appendEntry at the terminal state still settles the waiter, closes the child, and frees the slot', async () => {
    const h = harness({
      maxConcurrent: 1,
      appendEntry: (data) => {
        if (isTerminal(data.status)) throw new Error('persistence failed');
      },
    });
    const first = h.registry.start({ type: 'session', description: 'first', prompt: 'p' }).agentId;
    const second = h.registry.start({ type: 'session', description: 'second', prompt: 'p' }).agentId;
    const outcome = await within(h.registry.wait(first), 'first waiter');
    assert.equal(outcome.kind, 'terminal');
    await waitForTerminal(h, second);
    assert.equal(state(h, second), 'completed');
    await waitNoProcess(h);
  });

  it('a throwing notify still closes the child and frees the slot', async () => {
    const h = harness({
      maxConcurrent: 1,
      notify: () => {
        throw new Error('notification failed');
      },
    });
    const first = h.registry.start({ type: 'session', description: 'first', prompt: 'p', background: true }).agentId;
    const second = h.registry.start({ type: 'session', description: 'second', prompt: 'p' }).agentId;
    await waitForTerminal(h, first);
    const outcome = await within(h.registry.wait(second), 'second waiter');
    assert.equal(outcome.kind, 'terminal');
    assert.equal(h.notifications.length, 1);
    await waitNoProcess(h);
  });

  it('a throwing change listener still settles the waiter, closes the child, and frees the slot', async () => {
    const h = harness({ maxConcurrent: 1 });
    h.registry.subscribe((view: RunView) => {
      if (isTerminal(view.state)) throw new Error('listener failed');
    });
    const first = h.registry.start({ type: 'session', description: 'first', prompt: 'p' }).agentId;
    const second = h.registry.start({ type: 'session', description: 'second', prompt: 'p' }).agentId;
    const outcome = await within(h.registry.wait(first), 'first waiter');
    assert.equal(outcome.kind, 'terminal');
    await waitForTerminal(h, second);
    await waitNoProcess(h);
  });
});

describe('shutdown tracks every outstanding close', () => {
  it('shutdown during a resume that waits for the prior child resolves only after that child exited', async () => {
    const h = harness({
      childOptions: { turns: { turns: 1, ignoreStdinClose: true } },
      runDefaults: { stdinCloseGraceMs: 1_500, sigtermGraceMs: 200 },
    });
    const { agentId } = h.registry.start({ type: 'turns', description: 'resumed', prompt: 'p' });
    await within(h.registry.wait(agentId), 'first attempt');
    assert.equal(h.pids.length, 1);
    assert.ok(isAlive(h.pids[0]), 'the prior child is still closing');

    h.registry.sendMessage(agentId, 'again').catch(() => {});
    await within(h.registry.shutdown(), 'shutdown');
    assert.deepEqual(
      h.pids.filter((pid) => isAlive(pid)),
      [],
      'no child process outlives shutdown',
    );
    assert.equal(h.launches.length, 1);
  });
});

describe('persistence at the actual start', () => {
  it('writes a non-terminal record with the session file once the child started', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'turns', description: 'long', prompt: 'p', model: 'stub/model' });
    await waitForState(h, agentId, 'running');
    await waitFor(
      () => h.records.some((record) => !isTerminal(record.status) && record.sessionFile === h.sessionFile(agentId)),
      'a start record carrying the session file',
      { timeoutMs: 1_000 },
    );
    await h.registry.stop(agentId);
  });

  it('a run restored from its start records alone is interrupted and resumes on its session file', async () => {
    const first = harness();
    const { agentId } = first.registry.start({ type: 'turns', description: 'long', prompt: 'p' });
    await waitForState(first, agentId, 'running');
    await waitFor(() => first.records.some((record) => record.sessionFile !== undefined), 'a record with a session file', {
      timeoutMs: 1_000,
    }).catch(() => {});
    const startRecords = first.records.filter((record) => !isTerminal(record.status));
    await first.registry.stop(agentId);

    const second = harness({ childOptions: { turns: { turns: 1 } } });
    second.registry.restore(asEntries(startRecords));
    const view = second.registry.get(agentId);
    assert.equal(view?.state, 'interrupted');
    assert.equal(view?.sessionFile, first.sessionFile(agentId));
    await within(second.registry.sendMessage(agentId, 'continue'), 'resume');
    assert.equal(second.launches[0]?.input.resumeSessionFile, first.sessionFile(agentId));
    await waitForTerminal(second, agentId);
    await waitNoProcess(second);
    await waitNoProcess(first);
  });
});

describe('bounded retention after a run ends', () => {
  it('a large final text is not kept in full once the run is terminal, and its result still says it was truncated', async () => {
    const bound = 2 * MAX_OUTPUT_BYTES;
    const h = harness({ childOptions: { turns: { turns: 1, finalTextBytes: 1_000_000 } } });
    const { agentId } = h.registry.start({ type: 'turns', description: 'large', prompt: 'p' });
    const outcome = await within(h.registry.wait(agentId), 'terminal outcome');
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'completed', outcome.summary.reason);
    await waitNoProcess(h);

    const view = h.registry.get(agentId);
    assert.ok(view);
    const retained = [
      ['summary.finalText', outcome.summary.finalText],
      ['transcript.lastAssistantText', view.transcript.lastAssistantText ?? ''],
      ['activity', view.activity.join('\n')],
    ] as const;
    for (const [what, text] of retained) {
      assert.ok(Buffer.byteLength(text) <= bound, `${what} keeps ${Buffer.byteLength(text)} bytes`);
    }
    const again = await h.registry.wait(agentId);
    assert.equal(again.kind, 'terminal');
    if (again.kind !== 'terminal') return;
    assert.ok(Buffer.byteLength(again.summary.finalText) <= bound);
    assert.match(formatRunResult(again.summary).text, /Output truncated/);
  });
});

describe('restored runs keep the turn cap', () => {
  it('a resumed restored run keeps a persisted maxTurns over the current definition cap', async () => {
    const first = harness({ specMaxTurns: 3 });
    const { agentId } = first.registry.start({ type: 'turns', description: 'capped', prompt: 'p', maxTurns: 2 });
    await within(first.registry.wait(agentId), 'first attempt');
    assert.equal(state(first, agentId), 'stopped');
    assert.match(first.registry.get(agentId)?.reason ?? '', /maxTurns \(2\)/);
    assert.ok(first.records.length > 0);
    for (const record of first.records) assert.equal(record.maxTurns, 2);
    await waitNoProcess(first);

    const second = harness({ specMaxTurns: 4 });
    second.registry.restore(asEntries(first.records));
    assert.equal(state(second, agentId), 'stopped');
    await within(second.registry.sendMessage(agentId, 'continue'), 'resume');
    await waitForTerminal(second, agentId);
    assert.equal(state(second, agentId), 'stopped');
    assert.match(second.registry.get(agentId)?.reason ?? '', /maxTurns \(2\)/);
    await waitNoProcess(second);
  });

  it('leaves a definition-derived cap out of the records, and a restored run follows the current definition cap', async () => {
    const first = harness({ specMaxTurns: 2 });
    const { agentId } = first.registry.start({ type: 'turns', description: 'capped', prompt: 'p' });
    await within(first.registry.wait(agentId), 'first attempt');
    assert.equal(state(first, agentId), 'stopped');
    assert.match(first.registry.get(agentId)?.reason ?? '', /maxTurns \(2\)/);
    assert.ok(first.records.length > 0);
    for (const record of first.records) assert.equal('maxTurns' in record, false);
    await waitNoProcess(first);

    const second = harness({ specMaxTurns: 3 });
    second.registry.restore(asEntries(first.records));
    assert.equal(state(second, agentId), 'stopped');
    await within(second.registry.sendMessage(agentId, 'continue'), 'resume');
    await waitForTerminal(second, agentId);
    assert.equal(state(second, agentId), 'stopped');
    assert.match(second.registry.get(agentId)?.reason ?? '', /maxTurns \(3\)/);
    await waitNoProcess(second);
  });

  /** The records of a run that ended after one turn, with `maxTurns` set to `restoredMaxTurns` in each. */
  async function recordsWithMaxTurns(restoredMaxTurns: unknown): Promise<{ agentId: string; entries: ReturnType<typeof asEntries> }> {
    const first = harness({ specMaxTurns: 1 });
    const { agentId } = first.registry.start({ type: 'turns', description: 'capped', prompt: 'p' });
    await within(first.registry.wait(agentId), 'first attempt');
    await waitNoProcess(first);
    const entries = asEntries(first.records);
    for (const entry of entries) (entry.data as unknown as Record<string, unknown>).maxTurns = restoredMaxTurns;
    return { agentId, entries };
  }

  /** Resumes the restored run under a definition cap of `specMaxTurns` with a child that settles after five turns. */
  async function resumedReason(entries: ReturnType<typeof asEntries>, agentId: string, specMaxTurns: number | undefined) {
    const second = harness({ specMaxTurns, childOptions: { turns: { turns: 5 } } });
    second.registry.restore(entries);
    await within(second.registry.sendMessage(agentId, 'continue'), 'resume');
    await waitForTerminal(second, agentId);
    await waitNoProcess(second);
    return { state: state(second, agentId), reason: second.registry.get(agentId)?.reason ?? '', records: second.records };
  }

  for (const restoredMaxTurns of [1_000, Number.MAX_SAFE_INTEGER]) {
    it(`a persisted maxTurns of ${restoredMaxTurns} does not raise a tighter current definition cap on resume`, async () => {
      const { agentId, entries } = await recordsWithMaxTurns(restoredMaxTurns);
      const resumed = await resumedReason(entries, agentId, 2);
      assert.equal(resumed.state, 'stopped', resumed.reason);
      assert.match(resumed.reason, /maxTurns \(2\)/);
    });
  }

  for (const restoredMaxTurns of [Number.MAX_SAFE_INTEGER + 1, 2 ** 64, 1e300]) {
    it(`an unsafe persisted maxTurns of ${restoredMaxTurns} is dropped, and the resume follows the current definition cap`, async () => {
      const { agentId, entries } = await recordsWithMaxTurns(restoredMaxTurns);
      const resumed = await resumedReason(entries, agentId, 2);
      assert.equal(resumed.state, 'stopped', resumed.reason);
      assert.match(resumed.reason, /maxTurns \(2\)/);
      assert.ok(resumed.records.length > 0);
      for (const record of resumed.records) assert.equal('maxTurns' in record, false, 'the unsafe cap is not written back');
    });
  }

  it('a persisted maxTurns still applies when no definition cap does', async () => {
    const { agentId, entries } = await recordsWithMaxTurns(3);
    const resumed = await resumedReason(entries, agentId, undefined);
    assert.equal(resumed.state, 'stopped', resumed.reason);
    assert.match(resumed.reason, /maxTurns \(3\)/);
  });
});
