import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import * as rpcChild from '../../extensions/subagents/rpc-child.ts';
import { DEFAULT_ABORT_GRACE_MS } from '../../extensions/subagents/run.ts';
import {
  fakeSpawner,
  flush,
  gate,
  waitFor,
  waitForSpawn,
  waitForState,
  type FakeBehaviour,
  type FakeChild,
  type FakeSpawner,
  type Gate,
} from './fixtures/fake-child.ts';

/** Issue #29: the contract's stated worst case for a session shutdown. */
const SHUTDOWN_BOUND_MS = 2_250;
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

interface Harness {
  registry: Registry;
  spawner: FakeSpawner;
  /** Gates each launch's prompt preparation; its calls count the launches begun. */
  prep: Gate;
  dir: string;
}

function harness(maxConcurrent: number, behaviour: FakeBehaviour, removal?: Gate): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'registry-waits-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner(behaviour);
  const prep = gate();
  const registry = createRegistry({
    maxConcurrent,
    resolveChild: () => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: () => ({ command: 'fake-pi', args: [] }),
    }),
    runDefaults: {
      spawn: spawner.spawn,
      systemPromptDir: dir,
      createSystemPromptDir: prep.hook,
      removeSystemPromptFile: removal?.hook,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  return { registry, spawner, prep, dir };
}

function startRuns(registry: Registry, count: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(registry.start({ type: 'worker', description: `run ${i}`, prompt: 'p', background: true }).agentId);
  }
  return ids;
}

const liveChildren = (spawner: FakeSpawner): FakeChild[] => spawner.children.filter((child) => !child.exited);
const states = (registry: Registry) => registry.list().map((view) => view.state);

describe('concurrency: a slot is released only when the previous child has exited (#29)', () => {
  it('rapid completions with slow exits never exceed maxConcurrent live children', async () => {
    const { registry, spawner, prep } = harness(2, {});
    const ids = startRuns(registry, 6);
    await waitForState(registry, ids.slice(0, 2), 'running');
    assert.equal(spawner.children.length, 2);
    assert.equal(prep.calls.length, 2, 'only two runs began to launch');

    for (const child of liveChildren(spawner)) child.settle();
    await flush();
    assert.deepEqual(states(registry).slice(0, 2), ['completed', 'completed'], 'the first two runs completed');
    assert.equal(spawner.children.length, 2, 'no queued run launches while the completed children are still alive');
    assert.equal(prep.calls.length, 2, 'no queued run begins to launch while the completed children are still alive');
    assert.equal(spawner.maxLive, 2);

    // Release one exit at a time: each frees exactly one slot.
    while (registry.list().some((view) => view.state === 'queued')) {
      const before: number = spawner.children.length;
      const [first] = liveChildren(spawner);
      first.exit(0);
      await waitForSpawn(spawner, before + 1);
      assert.equal(spawner.children.length, before + 1, 'the queued run waits for the exit, then launches');
      await waitForState(registry, ids[before], 'running');
      assert.ok(spawner.live() <= 2, `live children ${spawner.live()} exceed maxConcurrent`);
      for (const child of liveChildren(spawner)) child.settle();
      await flush();
    }
    assert.ok(spawner.maxLive <= 2, `max live children ${spawner.maxLive} exceeded maxConcurrent`);
    assert.equal(spawner.children.length, 6, 'every run eventually launched');
  });

  it('rapid stops with slow exits never exceed maxConcurrent live children', async () => {
    const { registry, spawner, prep } = harness(2, {});
    const ids = startRuns(registry, 5);
    await waitForState(registry, ids.slice(0, 2), 'running');

    for (const id of ids.slice(0, 2)) void registry.stop(id);
    await flush();
    assert.deepEqual(states(registry).slice(0, 2), ['stopped', 'stopped']);
    assert.equal(spawner.children.length, 2, 'no queued run launches while the stopped children are still alive');
    assert.equal(prep.calls.length, 2, 'no queued run begins to launch while the stopped children are still alive');

    for (let round = 0; round < 10 && registry.list().some((view) => view.state === 'queued'); round++) {
      const running = registry.list().filter((view) => view.state === 'running');
      for (const view of running) void registry.stop(view.agentId);
      await flush();
      const before: number = spawner.children.length;
      const queued = registry.list().some((view) => view.state === 'queued');
      liveChildren(spawner)[0]?.exit(0);
      if (queued) await waitForState(registry, ids[before], 'running');
      assert.ok(spawner.live() <= 2, `live children ${spawner.live()} exceed maxConcurrent`);
    }
    assert.ok(spawner.maxLive <= 2, `max live children ${spawner.maxLive} exceeded maxConcurrent`);
    assert.equal(spawner.children.length, 5, 'every run eventually launched');
  });

  it('children that exit only on SIGTERM after their run completed hold their slot until then', async () => {
    const { registry, spawner, prep } = harness(1, { exitOnSigterm: true });
    const [first, second] = startRuns(registry, 3);
    await waitForState(registry, first, 'running');
    spawner.children[0].settle();
    await flush();
    assert.equal(spawner.children.length, 1, 'the queued run waits while the completed child is closing');
    assert.equal(prep.calls.length, 1, 'the queued run does not begin to launch while the completed child is closing');

    await advance(rpcChild.DEFAULT_STDIN_CLOSE_GRACE_MS + STEP_MS, () => spawner.children[0].exited);
    await waitForState(registry, second, 'running');
    assert.equal(spawner.children[0].exited, true);
    assert.equal(spawner.children.length, 2, 'the queued run launches once the child has exited');
    assert.equal(spawner.maxLive, 1);
  });
});

describe('shutdown: abort first, then stdin EOF, with shutdown deadlines (#29)', () => {
  it('escalates at the stated shutdown deadlines and ends exactly at the stated worst case', async () => {
    const { spawner, startedAt, doneAt } = await shutdownOf(1);
    const at = (what: string) => spawner.children[0].log.find((entry) => entry.what === what)?.at;
    assert.equal(at('signal:SIGTERM')! - startedAt, 1_000);
    assert.equal(at('signal:SIGKILL')! - startedAt, 2_000);
    assert.equal(doneAt! - startedAt, SHUTDOWN_BOUND_MS);
  });

  async function shutdownOf(childCount: number) {
    const behaviour: FakeBehaviour = { honourAbort: false, exitOnEof: false, exitOnSigterm: false, holdPipesAfterKill: true };
    const { registry, spawner } = harness(childCount, behaviour);
    const ids = startRuns(registry, childCount + 2);
    await waitForState(registry, ids.slice(0, childCount), 'running');
    assert.equal(spawner.children.length, childCount);
    assert.ok(
      registry
        .list()
        .slice(0, childCount)
        .every((view) => view.state === 'running'),
    );

    const startedAt = Date.now();
    let doneAt: number | undefined;
    void registry.shutdown().then(() => (doneAt = Date.now()));
    await flush();
    await advance(SHUTDOWN_BOUND_MS + STEP_MS, () => doneAt !== undefined);
    return { spawner, startedAt, doneAt };
  }

  function assertChildTeardown(child: FakeChild, startedAt: number): void {
    const at = (what: string) => child.log.find((entry) => entry.what === what)?.at;
    const order = child.log.map((entry) => entry.what);
    const abort = order.indexOf('command:abort');
    assert.ok(abort !== -1, `child ${child.pid} got no abort: ${order.join(', ')}`);
    assert.ok(abort < order.indexOf('stdin-eof'), `child ${child.pid} got stdin EOF before its abort: ${order.join(', ')}`);
    const sigterm = at('signal:SIGTERM');
    const sigkill = at('signal:SIGKILL');
    assert.ok(sigterm !== undefined && sigterm - startedAt <= 1_000 + STEP_MS, `SIGTERM at ${sigterm}, expected ~1000 ms after the abort`);
    assert.ok(sigkill !== undefined && sigkill - sigterm <= 1_000 + STEP_MS, `SIGKILL at ${sigkill}, expected ~1000 ms after SIGTERM`);
  }

  it('one never-exiting child finishes shutdown within 2.25 s', async () => {
    const { spawner, startedAt, doneAt } = await shutdownOf(1);
    assertChildTeardown(spawner.children[0], startedAt);
    assert.ok(doneAt !== undefined, `shutdown did not finish within ${SHUTDOWN_BOUND_MS} ms`);
    assert.ok(doneAt - startedAt <= SHUTDOWN_BOUND_MS, `shutdown took ${doneAt - startedAt} ms`);
  });

  it('many never-exiting children are torn down in parallel within 2.25 s', async () => {
    const { spawner, startedAt, doneAt } = await shutdownOf(8);
    for (const child of spawner.children) assertChildTeardown(child, startedAt);
    assert.ok(doneAt !== undefined, `shutdown did not finish within ${SHUTDOWN_BOUND_MS} ms`);
    assert.ok(doneAt - startedAt <= SHUTDOWN_BOUND_MS, `shutdown took ${doneAt - startedAt} ms`);
  });

  it('finishes within 2.25 s while prompt preparation and file removal are held, and the cleanup completes once they are released', async () => {
    const removal = gate({ held: true, andThen: (file) => rm(file, { force: true }) });
    const { registry, spawner, prep, dir } = harness(2, { exitOnEof: true }, removal);
    const [running] = startRuns(registry, 1);
    await waitForState(registry, running, 'running');
    prep.hold();
    const [preparing] = startRuns(registry, 1);
    assert.equal(prep.calls.length, 2);
    assert.equal(registry.get(preparing)?.state, 'starting');

    const startedAt = Date.now();
    let doneAt: number | undefined;
    void registry.shutdown().then(() => (doneAt = Date.now()));
    await waitFor(() => removal.calls.length === 1, 'the exited child to remove its prompt file');
    await advance(SHUTDOWN_BOUND_MS + STEP_MS, () => doneAt !== undefined);
    assert.ok(doneAt !== undefined, `shutdown did not finish within ${SHUTDOWN_BOUND_MS} ms`);
    assert.ok(doneAt - startedAt <= SHUTDOWN_BOUND_MS, `shutdown took ${doneAt - startedAt} ms`);
    assert.equal(spawner.children[0].exited, true);
    assert.equal(readdirSync(dir).length, 1, 'the removal of the exited child prompt file is still held');

    prep.release();
    await waitFor(() => removal.calls.length === 2, 'the prepared prompt file to be removed');
    assert.equal(readdirSync(dir).length, 2, 'both removals are held');
    removal.release();
    await waitFor(() => readdirSync(dir).length === 0, 'both prompt files to be removed');
    assert.equal(spawner.children.length, 1, 'the run prepared after the shutdown never spawns');
    assert.equal(registry.get(preparing)?.state, 'interrupted');
  });

  it('a normal stop keeps the existing stop grace', async () => {
    const { registry, spawner } = harness(1, { honourAbort: false });
    const [id] = startRuns(registry, 1);
    await waitForState(registry, id, 'running');
    const startedAt = Date.now();
    void registry.stop(id);
    await advance(DEFAULT_ABORT_GRACE_MS + rpcChild.DEFAULT_STDIN_CLOSE_GRACE_MS + STEP_MS);
    const child = spawner.children[0];
    const eof = child.log.find((entry) => entry.what === 'stdin-eof')?.at;
    const sigterm = child.log.find((entry) => entry.what === 'signal:SIGTERM')?.at;
    assert.ok(eof !== undefined && eof - startedAt >= DEFAULT_ABORT_GRACE_MS, `stdin EOF at ${eof}`);
    assert.ok(
      sigterm !== undefined && sigterm - startedAt >= DEFAULT_ABORT_GRACE_MS + rpcChild.DEFAULT_STDIN_CLOSE_GRACE_MS,
      `SIGTERM at ${sigterm}`,
    );
  });
});
