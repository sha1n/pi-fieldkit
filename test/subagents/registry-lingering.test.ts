import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { lingeringCount } from '../../extensions/subagents/lingering.ts';
import { createRegistry, type Notification, type Registry, type RunView } from '../../extensions/subagents/registry.ts';
import { createLaunchOrder, type LaunchOrder } from '../../extensions/subagents/run.ts';
import {
  DEFAULT_SIGTERM_GRACE_MS,
  DEFAULT_STDIN_CLOSE_GRACE_MS,
  KILL_CONFIRM_MS,
  SHUTDOWN_WORST_CASE_MS,
} from '../../extensions/subagents/rpc-child.ts';
import { fakeSpawner, flush, gate, waitFor, waitForState, type FakeBehaviour, type FakeSpawner, type Gate } from './fixtures/fake-child.ts';
import { current } from '../helpers/current.ts';

const STEP_MS = 10;
const UNCONFIRMED_AT = DEFAULT_STDIN_CLOSE_GRACE_MS + DEFAULT_SIGTERM_GRACE_MS + KILL_CONFIRM_MS;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
// A lingering child is reserved process-wide until it exits, so one that a failed test leaves alive would
// keep the next tests' runs queued.
afterEach(async () => {
  let pending = harnesses.length;
  for (const h of harnesses.splice(0)) {
    h.prep.release();
    void h.registry.shutdown().then(() => pending--);
    for (const child of h.spawner.children) child.exit(0);
  }
  await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => pending === 0);
  await flush();
  mock.timers.reset();
  assert.equal(pending, 0, 'every registry shut down');
  assert.equal(lingeringCount(), 0, 'no child stays reserved after the test');
});

async function advance(ms: number, until?: () => boolean): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += STEP_MS) {
    if (until?.()) return;
    mock.timers.tick(STEP_MS);
    await flush();
  }
}

interface Harness {
  registry: Registry;
  spawner: FakeSpawner;
  warnings: Array<{ at: number; message: string }>;
  notifications: Notification[];
  /** Gates each launch's prompt preparation; its calls count the launches begun. */
  prep: Gate;
  /** Counts the prompt file removals. */
  removal: Gate;
  /** Launches whose prompt file is prepared, and those whose launch turn came. */
  launches: { prepared: number; ready: number };
  dir: string;
}

const harnesses: Harness[] = [];

/** The registry's launch order, counting what each slot waits for. */
function observedLaunchOrder(launches: Harness['launches']): LaunchOrder {
  const order = createLaunchOrder();
  return {
    reserve() {
      const slot = order.reserve();
      return {
        fill(prepared, onReady, onError) {
          prepared.then(
            () => launches.prepared++,
            () => {},
          );
          slot.fill(
            prepared,
            () => {
              launches.ready++;
              onReady();
            },
            onError,
          );
        },
        release: () => slot.release(),
      };
    },
  };
}

function harness(maxConcurrent: number, behaviour: FakeBehaviour, onWarn?: (registry: Registry) => void): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'registry-lingering-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner(behaviour);
  const warnings: Harness['warnings'] = [];
  const notifications: Notification[] = [];
  const prep = gate();
  const removal = gate({ andThen: (file) => rm(file, { force: true }) });
  const launches = { prepared: 0, ready: 0 };
  const registry: Registry = createRegistry({
    maxConcurrent,
    launchOrder: observedLaunchOrder(launches),
    resolveChild: () => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: () => ({ command: 'fake-pi', args: [] }),
    }),
    runDefaults: {
      spawn: spawner.spawn,
      systemPromptDir: dir,
      createSystemPromptDir: prep.hook,
      removeSystemPromptFile: removal.hook,
    },
    appendEntry: () => {},
    notify: (notification) => notifications.push(notification),
    warn: (message) => {
      warnings.push({ at: Date.now(), message });
      onWarn?.(registry);
    },
    isCurrent: () => true,
  });
  const created = { registry, spawner, warnings, notifications, prep, removal, launches, dir };
  harnesses.push(created);
  return created;
}

/** A child that never exits on its own, not even on SIGKILL. */
const UNKILLABLE: FakeBehaviour = { honourAbort: false, exitOnSigkill: false };

describe('a child that does not exit after SIGKILL (#29)', () => {
  it('keeps its slot reserved, warns once, and shows its pid in the run view', async () => {
    const h = harness(1, UNKILLABLE);
    const [first, second] = ['a', 'b'].map(
      (d) => h.registry.start({ type: 'worker', description: d, prompt: 'p', background: true }).agentId,
    );
    await waitForState(h.registry, first, 'running');
    const pid = h.spawner.children[0].pid;
    h.spawner.children[0].settle();
    await flush();
    assert.equal(h.registry.get(first)?.state, 'completed');

    await advance(UNCONFIRMED_AT - STEP_MS);
    assert.deepEqual(h.warnings, []);
    assert.equal(h.registry.get(first)?.lingeringPids, undefined);
    await advance(2 * STEP_MS);
    assert.equal(h.warnings.length, 1);
    assert.match(
      current(() => h.warnings)[0]!.message,
      new RegExp(`${first}.*process ${pid}.*may still be running.*0 of 1 slots are usable`),
    );
    assert.deepEqual(h.registry.get(first)?.lingeringPids, [pid]);

    await advance(60_000);
    assert.equal(h.spawner.children.length, 1, 'the queued run waits while the process may be alive');
    assert.equal(h.prep.calls.length, 1, 'the queued run does not begin to launch while the process may be alive');
    assert.equal(h.spawner.maxLive, 1);
    assert.equal(h.warnings.length, 1, 'warned once');

    h.spawner.children[0].exit(0);
    await flush();
    assert.equal(h.registry.get(first)?.lingeringPids, undefined, 'the view clears once the process exits');
    await waitForState(h.registry, second, 'running');
    assert.equal(h.spawner.children.length, 2, 'the slot is released on the exit');
  });

  it('a run started from the warning counts the lingering child once', async () => {
    let admitted: RunView | undefined;
    const h = harness(2, UNKILLABLE, (registry) => {
      admitted ??= registry.start({ type: 'worker', description: 'b', prompt: 'p', background: true });
    });
    const first = h.registry.start({ type: 'worker', description: 'a', prompt: 'p', background: true }).agentId;
    await waitForState(h.registry, first, 'running');
    h.spawner.children[0].settle();
    await flush();
    await advance(UNCONFIRMED_AT + STEP_MS, () => admitted !== undefined);
    assert.ok(admitted, 'warned');
    // The view `start` returned inside the warning: how far the launch has come since then depends on real file I/O.
    assert.equal(admitted.state, 'starting', 'one of two slots is free while the child lingers');
    await waitForState(h.registry, admitted.agentId, 'running');
    assert.equal(h.spawner.children.length, 2, 'the admitted run spawned beside the lingering child');
    const third = h.registry.start({ type: 'worker', description: 'c', prompt: 'p', background: true });
    assert.equal(third.state, 'queued', 'the lingering child and the admitted run hold both slots');
  });

  it('a shutdown finishes within the worst case and reports the child', async () => {
    const h = harness(2, UNKILLABLE);
    const ids = ['a', 'b'].map((d) => h.registry.start({ type: 'worker', description: d, prompt: 'p', background: true }).agentId);
    await waitForState(h.registry, ids, 'running');
    const pids = h.spawner.children.map((child) => child.pid);
    const startedAt = Date.now();
    let doneAt: number | undefined;
    void h.registry.shutdown().then(() => (doneAt = Date.now()));
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => doneAt !== undefined);
    assert.ok(
      doneAt !== undefined && doneAt - startedAt <= SHUTDOWN_WORST_CASE_MS,
      `shutdown took ${doneAt === undefined ? 'too long' : doneAt - startedAt} ms`,
    );
    assert.equal(h.warnings.length, 2);
    for (const pid of pids)
      assert.ok(
        h.warnings.some((warning) =>
          new RegExp(`process ${pid} did not exit after SIGKILL and may still be running\\.$`).test(warning.message),
        ),
      );
    assert.deepEqual(h.notifications, []);
  });

  it('keeps its slot across a registry replacement until the process exits', async () => {
    const old = harness(1, UNKILLABLE);
    const orphanId = old.registry.start({ type: 'worker', description: 'old', prompt: 'p', background: true }).agentId;
    await waitForState(old.registry, orphanId, 'running');
    let shutDown = false;
    void old.registry.shutdown().then(() => (shutDown = true));
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => shutDown);
    assert.ok(shutDown);
    const [orphan] = old.spawner.children;
    assert.equal(orphan.exited, false);

    const next = harness(1, {});
    const { agentId } = next.registry.start({ type: 'worker', description: 'new', prompt: 'p', background: true });
    await advance(10_000);
    assert.equal(next.spawner.children.length, 0, 'the new registry waits for the orphaned child');
    assert.equal(next.prep.calls.length, 0, 'the new registry does not begin a launch while the orphaned child lives');
    assert.equal(next.registry.get(agentId)?.state, 'queued');

    orphan.exit(0);
    await waitForState(next.registry, agentId, 'running');
    assert.equal(next.spawner.children.length, 1, 'the slot is released on the observed exit');
    assert.equal(next.registry.get(agentId)?.state, 'running');
  });

  it('a shutdown that starts while a close waits on a close event that never comes finishes within the worst case', async () => {
    const h = harness(1, { exitOnEof: true, closeAfterExit: false });
    const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
    await waitForState(h.registry, agentId, 'running');
    h.spawner.children[0].settle();
    await flush();
    assert.equal(h.registry.get(agentId)?.state, 'completed');
    assert.equal(h.spawner.children[0].exited, true, 'the child exited on stdin EOF');
    assert.equal(h.spawner.children[0].closed, false, 'and never emits close');

    const startedAt = Date.now();
    let doneAt: number | undefined;
    void h.registry.shutdown().then(() => (doneAt = Date.now()));
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => doneAt !== undefined);
    assert.ok(doneAt !== undefined && doneAt - startedAt <= SHUTDOWN_WORST_CASE_MS, 'shutdown within its worst case');
  });

  it('a shutdown covers runs still writing their prompt file or waiting for their launch turn: none spawns', async () => {
    const h = harness(4, {});
    h.prep.hold();
    const ids = ['a', 'b', 'c'].map((d) => h.registry.start({ type: 'worker', description: d, prompt: 'p', background: true }).agentId);
    assert.ok(ids.every((id) => h.registry.get(id)?.state === 'starting'));
    // 'a' is still writing its prompt file; 'b' and 'c' have written theirs and wait for their launch turn behind it.
    h.prep.release(1);
    h.prep.release(2);
    await waitFor(() => h.launches.prepared === 2, 'the later prompt files to be prepared');
    await flush();
    assert.equal(h.launches.ready, 0, 'the prepared launches wait for their turn behind the held one');
    assert.equal(h.spawner.children.length, 0, 'the ready launches wait for their turn');
    let done = false;
    void h.registry.shutdown().then(() => (done = true));
    await advance(SHUTDOWN_WORST_CASE_MS + STEP_MS, () => done);
    assert.ok(done, 'shutdown finished');
    assert.equal(h.spawner.children.length, 0, 'no ready launch spawned after the shutdown');
    h.prep.release();
    await waitFor(() => h.removal.calls.length === 3, 'every prompt file, including the one written after the shutdown, to be removed');
    await waitFor(() => readdirSync(h.dir).length === 0, 'the prompt files to be gone');
    assert.equal(h.spawner.children.length, 0, 'no child spawned after the shutdown');
    assert.equal(h.launches.prepared, 3, 'the held launch was prepared after the shutdown');
    assert.equal(h.launches.ready, 0, 'no launch turn came after the shutdown');
    assert.ok(ids.every((id) => h.registry.get(id)?.state === 'interrupted'));
  });
});
