import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { after, describe, it } from 'node:test';
import { getHeapSnapshot } from 'node:v8';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { createRun, type AttemptHandle, type Run } from '../../extensions/subagents/run.ts';
import { fakeSpawner, waitFor, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';
import {
  answer,
  assertText,
  bytes,
  completedRun,
  createRetentionHarness,
  finalText,
  finish,
  prompted,
  RELEASED_OUTPUT_TEXT,
  releasedCount,
  retainedBytes,
  RETAINED_TEXT_BYTES,
  RUNS,
  TERMINAL_OUTPUT_BUDGET_BYTES,
  type Harness,
  type HarnessOptions,
} from './fixtures/terminal-retention.ts';

const tempDirs: string[] = [];
const registries: Registry[] = [];
const harness = (options?: HarnessOptions) => createRetentionHarness(options, tempDirs, registries);

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface HeapSnapshot {
  snapshot: { meta: { node_fields: string[] } };
  nodes: number[];
  strings: string[];
}

/** Heap bytes of the live nodes whose name starts with `prefix`; V8 collects garbage before it takes the snapshot. */
async function heapStringBytes(prefix: string): Promise<number> {
  const { snapshot, nodes, strings } = (await json(getHeapSnapshot())) as HeapSnapshot;
  const fields = snapshot.meta.node_fields;
  // A string's node is named by its content, cut to a maximum length.
  const name = fields.indexOf('name');
  const selfSize = fields.indexOf('self_size');
  let total = 0;
  for (let node = 0; node < nodes.length; node += fields.length)
    if (strings[nodes[node + name]!]!.startsWith(prefix)) total += nodes[node + selfSize]!;
  return total;
}

const MiB = 1024 * 1024;
/** The stderr tail a child keeps (`STDERR_TAIL_BYTES` in rpc-child). */
const STDERR_TAIL_BYTES = 64 * 1024;
/** A full stderr tail; a test that measures the heap passes a `marker` no other string there starts with. */
const stderrOf = (i: number, marker = 'stderr') => `${marker} ${i} `.padEnd(STDERR_TAIL_BYTES, 'e');
/** What the heap may hold where no stderr is kept: room for the marker literal, but not for one string per run. */
const NO_STDERR_BYTES = 1024;

describe('a released run keeps no output beyond its summary', () => {
  it('keeps the stderr of sequential stderr-heavy runs within the budget in memory', async () => {
    const h = harness();
    const marker = 'budgeted stderr';
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) ids.push(await completedRun(h, 'ok', stderrOf(i, marker)));
    // The fake children and their stream listeners belong to the test, not to what the registry keeps.
    h.spawner.children.length = 0;

    // Sums the heap nodes named by the marked stderr: `heapUsed` also moves by megabytes that are not stderr.
    const held = await heapStringBytes(marker);
    let reported = 0;
    for (const agentId of ids) {
      const outcome = await h.registry.wait(agentId);
      if (outcome.kind === 'terminal') reported += bytes(outcome.summary.stderrTail);
    }
    assert.ok(reported > 0 && held >= reported, `the snapshot shows ${held} of the ${reported} stderr bytes the summaries report`);
    // Ended attempts keeping theirs would hold the 19 MiB the 300 tails take.
    assert.ok(held <= TERMINAL_OUTPUT_BUDGET_BYTES, `the heap holds ${(held / MiB).toFixed(1)} MiB of stderr`);
  });

  it('stores no stderr for a released run whose child exits only after the release', async () => {
    const lingering = 48;
    const marker = 'lingering stderr';
    const h = harness({ exitOnEof: false, maxConcurrent: lingering + 4 });
    const ids: string[] = [];
    for (let i = 0; i < lingering; i++) {
      const index = h.spawner.children.length;
      const { agentId } = h.registry.start({ type: 'general-purpose', description: `lingering ${i}`, prompt: 'p' });
      const child = await prompted(h, index);
      child.writeStderr(stderrOf(i, marker));
      answer(child, 'ok');
      finish(child);
      ids.push(agentId);
    }
    const lingeringChildren = [...h.spawner.children];
    for (const agentId of ids) assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
    assert.ok(
      lingeringChildren.every((child) => !child.exited),
      'every child is still running after its run was published',
    );
    // The published summaries still hold these tails, which shows that the marker finds them.
    const published = await heapStringBytes(marker);
    assert.ok(published >= lingering * STDERR_TAIL_BYTES, `the snapshot shows only ${published} bytes of the published stderr`);

    for (let i = 0; i < RUNS && (await releasedCount(h, ids)) < lingering; i++)
      await completedRunOn(h, lingering, 'l'.repeat(RETAINED_TEXT_BYTES));
    assert.equal(await releasedCount(h, ids), lingering, 'every lingering run was released');
    for (const child of lingeringChildren) child.exit(0);
    // Shutdown resolves once every run's attempts have closed, so each detach has stored what it keeps.
    await h.registry.shutdown();
    const held = await heapStringBytes(marker);
    // The 48 children hold 3 MiB of stderr tails between them.
    assert.ok(held <= NO_STDERR_BYTES, `the heap holds ${held} bytes of stderr once the children exited`);
    for (const agentId of ids) assertText(await finalText(h, agentId), RELEASED_OUTPUT_TEXT, `${agentId} stays released`);
  });
});

/** `completedRun` for a harness whose first `skip` spawns linger; its child is told to exit once the run ended. */
async function completedRunOn(h: Harness, skip: number, text: string): Promise<string> {
  const index = h.spawner.children.length;
  assert.ok(index >= skip);
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `run ${index}`, prompt: 'p' });
  const child = await prompted(h, index);
  answer(child, text);
  finish(child);
  await waitFor(() => h.registry.get(agentId)?.state === 'completed', `${agentId} completed`);
  child.exit(0);
  assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
  return agentId;
}

/** The stderr retention an attempt handle offers once its run's summary was published with a snapshot of its stderr. */
type ReleasableAttempt = AttemptHandle & { releaseStderr?: () => void };

/** A run on `spawner` whose child lingers until the test exits it. */
function lingeringRun(spawner: FakeSpawner): Run {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'registry-terminal-retention-run-')));
  tempDirs.push(dir);
  return createRun({
    agentId: 'abcdef',
    type: 'general-purpose',
    description: 'stderr',
    prompt: 'p',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: dir,
    buildLaunch: () => ({ command: 'fake-pi', args: [] }),
    spawn: spawner.spawn,
    requestTimeoutMs: 2_000,
    abortGraceMs: 1_000,
    stdinCloseGraceMs: 60_000,
    sigtermGraceMs: 60_000,
  });
}

async function endedRun(stderr: string): Promise<{ run: Run; child: FakeChild; attempt: ReleasableAttempt }> {
  const spawner = fakeSpawner({ exitOnEof: false });
  const run = lingeringRun(spawner);
  run.start();
  await waitFor(() => spawner.children[0]?.commands.some((command) => command.type === 'prompt') === true, 'prompted');
  const child = spawner.children[0]!;
  child.writeStderr(stderr);
  answer(child, 'ok');
  finish(child);
  assert.equal(await run.whenTerminal(), 'completed');
  return { run, child, attempt: run.currentAttempt() };
}

describe('a published summary holds the only stderr a run keeps', () => {
  it('discards the attempt stderr on release, and the stderr its child writes before a later exit', async () => {
    const { run, child, attempt } = await endedRun('before the end\n');
    assert.equal(attempt.stderrTail, 'before the end\n', 'the attempt reports its stderr until the summary takes it');
    assert.equal(typeof attempt.releaseStderr, 'function', 'the attempt handle releases its stderr');
    attempt.releaseStderr?.();
    assert.equal(attempt.stderrTail, '');
    assert.equal(run.stderrTail, '');

    child.writeStderr(stderrOf(1));
    assert.equal(attempt.stderrTail, '', 'stderr written after the release is not kept');
    child.exit(0);
    await attempt.closed;
    assert.equal(attempt.stderrTail, '', 'the detach stores no tail');
    assert.equal(run.stderrTail, '');
  });

  it('discards the attempt stderr on release after the child already exited and detached', async () => {
    const { run, child, attempt } = await endedRun(stderrOf(2));
    child.exit(0);
    await attempt.closed;
    assert.equal(attempt.stderrTail, stderrOf(2), 'the detached attempt keeps its tail until the summary takes it');
    assert.equal(typeof attempt.releaseStderr, 'function', 'the attempt handle releases its stderr');
    attempt.releaseStderr?.();
    assert.equal(attempt.stderrTail, '');
    assert.equal(run.stderrTail, '');
  });

  it('reports exactly the stderr written before publication, however much the lingering child writes after it', async () => {
    const h = harness({ exitOnEof: false });
    const { agentId } = h.registry.start({ type: 'general-purpose', description: 'late stderr', prompt: 'p' });
    const child = await prompted(h, 0);
    child.writeStderr('early\n');
    answer(child, 'ok');
    finish(child);
    const outcome = await h.registry.wait(agentId);
    assert.ok(outcome.kind === 'terminal');
    assert.equal(outcome.summary.stderrTail, 'early\n');
    assert.ok(!child.exited, 'the child outlasted the drain grace');

    child.writeStderr(stderrOf(3));
    child.exit(0);
    await h.registry.shutdown();
    const after = await h.registry.wait(agentId);
    assert.ok(after.kind === 'terminal');
    assert.equal(after.summary.stderrTail, 'early\n', 'the published summary is the only stderr reported');
    assert.equal(await retainedBytes(h, agentId), bytes('ok') * 2 + bytes(h.registry.get(agentId)?.activity.join('\n')) + bytes('early\n'));
  });

  it('counts a published run without output in the eviction order, releasing it before newer runs', async () => {
    const h = harness({ exitOnEof: false, maxConcurrent: 2 });
    const { agentId: silent } = h.registry.start({ type: 'general-purpose', description: 'silent', prompt: 'p' });
    const child = await prompted(h, 0);
    answer(child, '');
    finish(child);
    const outcome = await h.registry.wait(silent);
    assert.ok(outcome.kind === 'terminal');
    assert.equal(await retainedBytes(h, silent), 0, 'the run published no output');
    child.writeStderr(stderrOf(4));
    child.exit(0);

    const ids = [silent];
    for (let i = 0; (await finalText(h, ids[1] ?? silent)) !== RELEASED_OUTPUT_TEXT; i++) {
      assert.ok(i < RUNS, 'the first run with output was released');
      ids.push(await completedRunOn(h, 1, 'c'.repeat(RETAINED_TEXT_BYTES)));
    }
    assertText(await finalText(h, silent), RELEASED_OUTPUT_TEXT, 'the older run without output was released first');
  });

  it('keeps no stderr a lingering child writes after its unreleased run was published', async () => {
    const runs = 48;
    const marker = 'late-written stderr';
    const h = harness({ exitOnEof: false, maxConcurrent: runs + 4 });
    const ids: string[] = [];
    for (let i = 0; i < runs; i++) {
      ids.push(h.registry.start({ type: 'general-purpose', description: `late ${i}`, prompt: 'p' }).agentId);
      const child = await prompted(h, i);
      // The first run's summary keeps one tail, which shows that the marker finds stderr a run keeps.
      if (i === 0) child.writeStderr(stderrOf(i, marker));
      answer(child, 'ok');
      finish(child);
    }
    for (const agentId of ids) assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
    assert.equal(await releasedCount(h, ids), 0, 'no run was released');
    const published = await heapStringBytes(marker);
    assert.ok(published >= STDERR_TAIL_BYTES, `the snapshot shows only ${published} bytes of the one published tail`);

    for (const [i, child] of h.spawner.children.entries()) {
      assert.ok(!child.exited, 'the child outlasted the drain grace');
      child.writeStderr(stderrOf(runs + i, marker));
      child.exit(0);
    }
    // Shutdown resolves once every run's attempts have closed, so each detach has stored what it keeps.
    await h.registry.shutdown();
    const held = await heapStringBytes(marker);
    // The 48 children's late tails take 3 MiB.
    const limit = STDERR_TAIL_BYTES + NO_STDERR_BYTES;
    assert.ok(held >= STDERR_TAIL_BYTES && held <= limit, `the heap holds ${held} bytes of stderr, not just the one published tail`);
    for (const [i, agentId] of ids.entries()) {
      const outcome = await h.registry.wait(agentId);
      const expected = i === 0 ? stderrOf(0, marker) : undefined;
      assert.ok(outcome.kind === 'terminal' && outcome.summary.stderrTail === expected, `${agentId} reports no late stderr`);
    }
  });
});
