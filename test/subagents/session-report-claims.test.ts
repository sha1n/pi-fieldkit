import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs, { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry, type SubagentRunRecord } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const SESSION_CONTENT = `${JSON.stringify({ type: 'session', id: 'header', version: 3, cwd: '/work/project', timestamp: '2026-01-01T00:00:00Z' })}\n`;

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];
const restoreFs: Array<() => void> = [];

afterEach(() => {
  for (const restore of restoreFs.splice(0)) restore();
});

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function sessionDirOf(): { root: string; sessionDir: string; reported: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-report-claims-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const reported = join(sessionDir, 'child.jsonl');
  writeFileSync(reported, SESSION_CONTENT);
  return { root, sessionDir, reported };
}

/**
 * A registry whose child sessions live in `sessionDir`. The child of every run reports `reports[agentId]` through
 * `get_state` and, with `slow`, waits 100 ms between its events; new runs get `ids` in order. `records` holds every persisted
 * run record.
 */
function harness(sessionDir: string, ids: string[], { slow = false } = {}) {
  const reports: Record<string, string> = {};
  const records: SubagentRunRecord[] = [];
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const pending = [...ids];
  const registry = createRegistry({
    maxConcurrent: 4,
    createAgentId: () => {
      const id = pending.shift();
      assert.ok(id, 'the test named an id for every run it starts');
      return id;
    },
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        const stubOptions = {
          ...(reports[agentId] === undefined ? {} : { sessionFile: reports[agentId] }),
          ...(slow ? { eventDelayMs: 100 } : {}),
        };
        return {
          command: process.execPath,
          args: [STUB],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: JSON.stringify(stubOptions) },
        };
      },
    }),
    runDefaults: {
      spawn: asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
        const proc = nodeSpawn(cmd, args, spawnOptions);
        spawned.push(proc);
        return proc;
      }),
      systemPromptDir: sessionDir,
      sessionDir,
      requestTimeoutMs: 10_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: (customType, data) => {
      if (customType === SUBAGENT_RUN_ENTRY) records.push(data);
    },
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, reports, records, launches };
}

const start = (registry: Registry, description: string) =>
  registry.start({ type: 'general-purpose', description, prompt: 'p', background: true });

/**
 * Holds every `fs.promises` realpath, lstat and stat call whose path is `path` while armed, through the builtin module
 * seam, until `release`. Calls made while disarmed pass. `counts` tracks the calls on `path` started and settled, so a
 * test can wait until no lookup of it is in flight.
 */
function gateLookupsOf(path: string) {
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const names = ['realpath', 'lstat', 'stat'];
  const originals = new Map(names.map((name) => [name, promises[name]!]));
  let armed = false;
  const held: Array<() => void> = [];
  const counts = { started: 0, settled: 0 };
  for (const name of names) {
    const original = originals.get(name)!;
    promises[name] = async function (this: unknown, ...args: unknown[]) {
      if (args[0] !== path) return original.apply(this, args);
      counts.started++;
      try {
        if (armed) await new Promise<void>((resolve) => held.push(resolve));
        return await original.apply(this, args);
      } finally {
        counts.settled++;
      }
    };
  }
  syncBuiltinESMExports();
  restoreFs.push(() => {
    for (const [name, original] of originals) promises[name] = original;
    syncBuiltinESMExports();
  });
  return {
    held,
    counts,
    /**
     * Waits until every call on `path` settled, at least `atLeast` of them. A lookup's next call starts in the microtasks
     * after the previous one settles, before the next poll, so a lookup that makes no further call has then ended.
     */
    quiet: (atLeast: number) => waitFor(() => counts.settled >= atLeast && counts.settled === counts.started, 'the lookups to settle'),
    arm: () => {
      armed = true;
    },
    disarm: () => {
      armed = false;
    },
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

describe('a session file report whose lookup completes after the run ended', () => {
  it('does not change the ended run: its view, its terminal result and its restored record agree on no session file', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const h = harness(sessionDir, ['late01'], { slow: true });
    h.reports.late01 = reported;
    const gate = gateLookupsOf(reported);
    gate.arm();
    start(h.registry, 'reports late');
    await waitFor(() => gate.held.length > 0, 'the report lookup to be held');
    gate.disarm();
    await h.registry.stop('late01');
    const outcome = await h.registry.wait('late01', { untilTerminal: true });
    assert.equal(outcome.kind, 'terminal');
    const atEnd = h.registry.get('late01')?.sessionFile;

    gate.release();
    await sleep(300);

    const view = h.registry.get('late01');
    assert.equal(view?.sessionFile, atEnd, 'the late lookup does not change the ended run');
    assert.equal(atEnd, undefined, 'a report not validated when the run ended is dropped');
    assert.equal(outcome.kind === 'terminal' ? outcome.ended.sessionFile : 'none', undefined);
    const last = h.records.filter((record) => record.agentId === 'late01').at(-1);
    assert.equal(last?.sessionFile, undefined, 'the terminal record names no session file');

    const reloaded = harness(sessionDir, []);
    reloaded.registry.restore(h.records.map((data) => ({ type: 'custom', customType: SUBAGENT_RUN_ENTRY, data })));
    assert.equal(reloaded.registry.get('late01')?.sessionFile, undefined, 'the restored run names no session file');
  });

  it('leaves the path free for a later run of the same parent', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const h = harness(sessionDir, ['late01', 'next01'], { slow: true });
    h.reports.late01 = reported;
    const gate = gateLookupsOf(reported);
    gate.arm();
    start(h.registry, 'reports late');
    await waitFor(() => gate.held.length > 0, 'the report lookup to be held');
    gate.disarm();
    await h.registry.stop('late01');
    await h.registry.wait('late01', { untilTerminal: true });
    gate.release();
    await sleep(300);

    h.reports.next01 = reported;
    start(h.registry, 'reports the freed path');
    await waitFor(() => h.registry.get('next01')?.sessionFile !== undefined, 'the later run to keep the path', { timeoutMs: 3_000 });
    assert.equal(h.registry.get('next01')?.sessionFile, reported);
  });
});

describe('two starting runs that report the same session file', () => {
  it('leave it to the earlier report, also when its lookup completes second', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const h = harness(sessionDir, ['first1', 'second'], { slow: true });
    h.reports.first1 = reported;
    h.reports.second = reported;
    const gate = gateLookupsOf(reported);
    gate.arm();
    start(h.registry, 'reports first');
    await waitFor(() => gate.held.length > 0, 'the earlier report lookup to be held');
    gate.disarm();
    start(h.registry, 'reports second');
    // The later report is decided while the earlier one is pending: it is refused, and its run ends without a file.
    await h.registry.wait('second', { untilTerminal: true });
    assert.equal(h.registry.get('second')?.sessionFile, undefined, 'the later report is refused while the earlier is pending');
    gate.release();

    await h.registry.wait('first1', { untilTerminal: true });
    await h.registry.wait('second', { untilTerminal: true });
    assert.equal(h.registry.get('first1')?.sessionFile, reported);
    assert.equal(h.registry.get('second')?.sessionFile, undefined, 'the later report is refused');
  });

  it('let a later report take the file once the earlier one was refused by its check', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const extra = join(sessionDir, 'extra-link.jsonl');
    fs.linkSync(reported, extra);
    const h = harness(sessionDir, ['first1', 'second'], { slow: true });
    h.reports.first1 = reported;
    h.reports.second = reported;
    start(h.registry, 'reports a file with two links');
    await h.registry.wait('first1', { untilTerminal: true });
    assert.equal(h.registry.get('first1')?.sessionFile, undefined, 'the earlier report is refused');
    fs.rmSync(extra);
    start(h.registry, 'reports the file once it has one link');
    await waitFor(() => h.registry.get('second')?.sessionFile !== undefined, 'the later run to keep the file', { timeoutMs: 3_000 });
    assert.equal(h.registry.get('second')?.sessionFile, reported);
  });

  it('let a later report take the file once the earlier run was stopped before its lookup completed', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const h = harness(sessionDir, ['first1', 'second'], { slow: true });
    h.reports.first1 = reported;
    h.reports.second = reported;
    const gate = gateLookupsOf(reported);
    gate.arm();
    start(h.registry, 'reports first');
    await waitFor(() => gate.held.length > 0, 'the earlier report lookup to be held');
    gate.disarm();
    await h.registry.stop('first1');
    await h.registry.wait('first1', { untilTerminal: true });

    // The stopped run's lookup is still held: its reservation is stale and does not block the replacement.
    assert.equal(gate.held.length > 0, true, 'the stopped run’s lookup is still pending');
    start(h.registry, 'reports after the stop');
    await h.registry.wait('second', { untilTerminal: true });
    assert.equal(h.registry.get('second')?.sessionFile, reported);

    const settledBefore = gate.counts.settled;
    gate.release();
    await gate.quiet(settledBefore + 1);
    assert.equal(h.registry.get('second')?.sessionFile, reported, 'the stale lookup does not take the file back');
    assert.equal(h.registry.get('first1')?.sessionFile, undefined);
  });
});

describe('a run that ends right after the registry committed its report', () => {
  it('ends with its record and the path ownership in agreement', async () => {
    const { sessionDir, reported } = sessionDirOf();
    const h = harness(sessionDir, ['ended1', 'next01'], { slow: true });
    h.reports.ended1 = reported;
    // The commitment of `ended1`'s claim records the path with its agent id; a stop is queued right then, so it runs after
    // the commitment's synchronous step and before the run resumes from its await.
    const originalSet = Map.prototype.set;
    let queued = false;
    Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      const result = originalSet.call(this, key, value);
      if (!queued && key === reported && value === 'ended1') {
        queued = true;
        queueMicrotask(() => {
          void h.registry.stop('ended1');
        });
      }
      return result;
    };
    try {
      start(h.registry, 'ends at the commitment');
      await h.registry.wait('ended1', { untilTerminal: true });
    } finally {
      Map.prototype.set = originalSet;
    }
    assert.equal(queued, true, 'the claim was committed');

    const recorded = h.records.filter((record) => record.agentId === 'ended1').at(-1)?.sessionFile;
    assert.equal(h.registry.get('ended1')?.sessionFile, recorded, 'the view and the terminal record agree');
    h.reports.next01 = reported;
    start(h.registry, 'reports the same path');
    await h.registry.wait('next01', { untilTerminal: true });
    const next = h.registry.get('next01')?.sessionFile;
    if (recorded === reported) assert.equal(next, undefined, 'the path the ended run recorded stays its own');
    else assert.equal(next, reported, 'a path the ended run did not record is not held by it');
  });
});
