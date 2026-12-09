import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import { createRegistry, type Registry, type RunView } from '../../extensions/subagents/registry.ts';
import { createRun, type AttemptHandle, type LaunchInput, type Run } from '../../extensions/subagents/run.ts';
import { fakeSpawner, waitFor, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';

/** The aggregate bytes of output that terminal runs keep in memory; the oldest runs' output is released first. */
const TERMINAL_OUTPUT_BUDGET_BYTES = 8 * 1024 * 1024;
/** The final text of a terminal run whose output was released to stay within the budget. */
const RELEASED_OUTPUT_TEXT = '[output released from memory]';
/** The final text a terminal run keeps at most (`RETAINED_TEXT_BYTES` in the registry). */
const RETAINED_TEXT_BYTES = 2 * MAX_OUTPUT_BYTES;
/** Enough runs at the retained cap to exceed the budget by more than one run. */
const RUNS = Math.ceil(TERMINAL_OUTPUT_BUDGET_BYTES / RETAINED_TEXT_BYTES) + 16;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  registry: Registry;
  spawner: FakeSpawner;
  launches: Array<{ agentId: string; input: LaunchInput }>;
}

interface HarnessOptions {
  /** Whether the child reports a session file the registry accepts; default true. */
  withSession?: boolean;
  /** Whether the child exits once its stdin closes; default true. Otherwise it lingers until the test exits it. */
  exitOnEof?: boolean;
  maxConcurrent?: number;
}

function harness({ withSession = true, exitOnEof = true, maxConcurrent = 4 }: HarnessOptions = {}): Harness {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'registry-terminal-retention-')));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ exitOnEof, ...(withSession ? { sessionDir: dir } : {}) });
  const launches: Harness['launches'] = [];
  const registry = createRegistry({
    maxConcurrent,
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (input: LaunchInput) => {
        launches.push({ agentId, input });
        return { command: 'fake-pi', args: [] };
      },
    }),
    runDefaults: {
      spawn: spawner.spawn,
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      // A lingering child stays until the test exits it.
      stdinCloseGraceMs: exitOnEof ? 200 : 60_000,
      sigtermGraceMs: exitOnEof ? 200 : 60_000,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, spawner, launches };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };

/** Writes one assistant turn whose text is `text`. */
function answer(child: FakeChild, text: string): void {
  const message = { role: 'assistant', content: [{ type: 'text', text }], usage, stopReason: 'stop', timestamp: 1 };
  child.writeStdout(line({ type: 'agent_start' }));
  child.writeStdout(line({ type: 'turn_start' }));
  child.writeStdout(line({ type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } }));
  child.writeStdout(line({ type: 'message_end', message }));
  child.writeStdout(line({ type: 'turn_end', message, toolResults: [] }));
}

function finish(child: FakeChild): void {
  child.writeStdout(line({ type: 'agent_end', messages: [], willRetry: false }));
  child.settle();
}

/** The child of the `index`th spawn, once it received its prompt. */
async function prompted(h: Harness, index: number): Promise<FakeChild> {
  await waitFor(() => h.spawner.children[index]?.commands.some((command) => command.type === 'prompt') === true, `spawn ${index} prompted`);
  return h.spawner.children[index]!;
}

/** Starts a run whose child answers `text` once and ends; resolves once the run is terminal. */
async function completedRun(h: Harness, text: string, stderr = ''): Promise<string> {
  const index = h.spawner.children.length;
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `run ${index}`, prompt: 'p' });
  const child = await prompted(h, index);
  if (stderr !== '') child.writeStderr(stderr);
  answer(child, text);
  finish(child);
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  return agentId;
}

const bytes = (text: string | undefined) => Buffer.byteLength(text ?? '', 'utf8');

/**
 * The output a terminal run keeps: its published final text, stderr tail and reason (child-supplied diagnostics of up to
 * MAX_OUTPUT_BYTES), and its transcript's last text and activity. The released text is one shared constant and is not
 * counted.
 */
async function retainedBytes(h: Harness, agentId: string): Promise<number> {
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  if (outcome.kind !== 'terminal') return 0;
  const view = h.registry.get(agentId) as RunView;
  return (
    (outcome.summary.finalText === RELEASED_OUTPUT_TEXT ? 0 : bytes(outcome.summary.finalText)) +
    bytes(outcome.summary.stderrTail) +
    bytes(outcome.summary.reason) +
    bytes(view.transcript.lastAssistantText) +
    bytes(view.activity.join('\n'))
  );
}

async function finalText(h: Harness, agentId: string): Promise<string> {
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  return outcome.kind === 'terminal' ? outcome.summary.finalText : '';
}

/** Compares long texts by identity, reporting only their size and head on a mismatch. */
function assertText(actual: string, expected: string, what: string): void {
  assert.ok(actual === expected, `${what}: got ${bytes(actual)} bytes starting ${JSON.stringify(actual.slice(0, 40))}`);
}

describe('terminal runs share a bounded output budget', () => {
  it('keeps the output of sequential terminal runs within the budget, releasing the oldest first', async () => {
    const h = harness();
    const text = (i: number) => `${i}:`.padEnd(RETAINED_TEXT_BYTES, 'x');
    const ids: string[] = [];
    for (let i = 0; i < RUNS; i++) ids.push(await completedRun(h, text(i)));

    let total = 0;
    for (const agentId of ids) total += await retainedBytes(h, agentId);
    assert.ok(total <= TERMINAL_OUTPUT_BUDGET_BYTES, `terminal runs keep ${total} bytes of output`);

    assertText(await finalText(h, ids[0]!), RELEASED_OUTPUT_TEXT, 'the oldest run was released');
    assertText(h.registry.get(ids[0]!)?.transcript.lastAssistantText ?? '', '', 'its transcript text is released too');
    assert.deepEqual(h.registry.get(ids[0]!)?.activity, []);
    assertText(await finalText(h, ids.at(-1)!), text(RUNS - 1), 'the newest run keeps its output');
  });

  it('keeps a released run listed, with its id, state and session file, and resumable on that file', async () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < RUNS; i++) ids.push(await completedRun(h, 'y'.repeat(RETAINED_TEXT_BYTES)));
    const oldest = ids[0]!;
    assertText(await finalText(h, oldest), RELEASED_OUTPUT_TEXT, 'the oldest run was released');

    const view = h.registry.get(oldest);
    assert.equal(view?.state, 'completed');
    assert.equal(view?.type, 'general-purpose');
    assert.equal(view?.description, 'run 0');
    const sessionFile = view?.sessionFile;
    assert.ok(sessionFile, 'the released run keeps its session file');
    assert.equal(h.registry.list().length, RUNS, 'every run stays listed');

    const index = h.spawner.children.length;
    h.registry.resume(oldest, 'continue', { background: false });
    const child = await prompted(h, index);
    assert.equal(h.launches.at(-1)?.agentId, oldest);
    assert.equal(h.launches.at(-1)?.input.resumeSessionFile, sessionFile);
    answer(child, 'resumed answer');
    finish(child);
    assert.equal(await finalText(h, oldest), 'resumed answer', 'the resumed attempt reports its own output');
  });

  it('never releases the output of a run that has not ended', async () => {
    const h = harness();
    const liveText = 'live:'.padEnd(RETAINED_TEXT_BYTES, 'z');
    const { agentId: live } = h.registry.start({ type: 'general-purpose', description: 'live', prompt: 'p' });
    const liveChild = await prompted(h, 0);
    answer(liveChild, liveText);
    await waitFor(() => h.registry.get(live)?.transcript.lastAssistantText === liveText, 'live text');

    for (let i = 0; i < RUNS; i++) await completedRun(h, 'w'.repeat(RETAINED_TEXT_BYTES));
    assert.equal(h.registry.get(live)?.state, 'running');
    assertText(h.registry.get(live)?.transcript.lastAssistantText ?? '', liveText, 'the live run keeps its text');

    finish(liveChild);
    assertText(await finalText(h, live), liveText, 'a run that ends after the others keeps its output');
  });
});

/** The output all terminal runs `ids` keep, as `retainedBytes` counts it. */
async function totalRetained(h: Harness, ids: readonly string[]): Promise<number> {
  let total = 0;
  for (const agentId of ids) total += await retainedBytes(h, agentId);
  return total;
}

async function releasedCount(h: Harness, ids: readonly string[]): Promise<number> {
  let released = 0;
  for (const agentId of ids) if ((await finalText(h, agentId)) === RELEASED_OUTPUT_TEXT) released++;
  return released;
}

/** Heap bytes in use once garbage is collected. */
async function heapUsed(): Promise<number> {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  return process.memoryUsage().heapUsed;
}

const MiB = 1024 * 1024;
/** The stderr tail a child keeps (`STDERR_TAIL_BYTES` in rpc-child). */
const STDERR_TAIL_BYTES = 64 * 1024;
const stderrOf = (i: number) => `stderr ${i} `.padEnd(STDERR_TAIL_BYTES, 'e');

describe('the terminal output budget is strict', () => {
  it('keeps the retained output within the budget after every completion, small outputs included', async () => {
    const h = harness();
    const text = (i: number) => `${i}:`.padEnd(16 * 1024 + 5, 's');
    const ids: string[] = [];
    for (let i = 0; i < 600; i++) {
      ids.push(await completedRun(h, text(i)));
      const total = await totalRetained(h, ids);
      assert.ok(total <= TERMINAL_OUTPUT_BUDGET_BYTES, `after run ${i}, terminal runs keep ${total} bytes`);
    }
    assert.ok((await releasedCount(h, ids)) > 0, 'the small outputs alone exceeded the budget');
  });

  it('keeps an output exactly at the remaining budget without a release, even after releases, and releases for any byte more', async () => {
    const h = harness();
    const text = (i: number, length: number) => `${i}:`.padEnd(length, 'b');
    const t0 = 16 * 1024 + 5;
    const ids = [await completedRun(h, text(0, t0))];
    const filling = Math.ceil(TERMINAL_OUTPUT_BUDGET_BYTES / (2 * t0)) + 8;
    while (ids.length < filling) ids.push(await completedRun(h, text(ids.length, t0)));
    assert.ok((await releasedCount(h, ids)) > 0, 'some runs were released');

    // Bytes a run keeps besides its final and last text: its activity line, the first 1 KiB of a text this long.
    const activity = bytes(h.registry.get(ids.at(-1)!)?.activity.join('\n'));
    const remaining = TERMINAL_OUTPUT_BUDGET_BYTES - (await totalRetained(h, ids));
    assert.ok(remaining - activity >= 4 * 1024, `the remaining ${remaining} bytes leave room for a run whose output fills them`);
    const length = Math.floor((remaining - activity) / 2);
    const stderr = 'x'.repeat(remaining - activity - 2 * length);
    const released = await releasedCount(h, ids);
    ids.push(await completedRun(h, text(ids.length, length), stderr));
    assert.equal(await retainedBytes(h, ids.at(-1)!), remaining, 'the new run keeps exactly the remaining bytes');
    assert.equal(await totalRetained(h, ids), TERMINAL_OUTPUT_BUDGET_BYTES);
    assert.equal(await releasedCount(h, ids), released, 'filling the budget exactly releases nothing; released runs count for nothing');

    ids.push(await completedRun(h, 'x'));
    assert.equal(await releasedCount(h, ids), released + 1, 'a one-character output over the budget releases the oldest run');
    assert.ok((await totalRetained(h, ids)) <= TERMINAL_OUTPUT_BUDGET_BYTES);
  });

  it('reports exactly the released text for a released run without a session file', async () => {
    const h = harness({ withSession: false });
    const ids: string[] = [];
    for (let i = 0; i < RUNS; i++) ids.push(await completedRun(h, 'n'.repeat(RETAINED_TEXT_BYTES)));
    assert.equal(h.registry.get(ids[0]!)?.sessionFile, undefined, 'the run has no session file');
    assertText(await finalText(h, ids[0]!), RELEASED_OUTPUT_TEXT, 'the released run without a session file');
  });
});

describe('a released run keeps no output beyond its summary', () => {
  it('keeps the stderr of sequential stderr-heavy runs within the budget in memory', async () => {
    const runs = 300;
    /** Heap growth of `runs` sequential runs with `stderr`, kept alive; the test's own fake children are released first. */
    const growthOf = async (stderr: (i: number) => string): Promise<number> => {
      const h = harness();
      const before = await heapUsed();
      for (let i = 0; i < runs; i++) await completedRun(h, 'ok', stderr(i));
      // The fake children and their stream listeners belong to the test, not to what the registry keeps.
      h.spawner.children.length = 0;
      return (await heapUsed()) - before;
    };
    // Warms the code paths up, so that compilation is not measured in either harness.
    await growthOf(stderrOf);
    const control = await growthOf(() => '');
    const stderrHeavy = await growthOf(stderrOf);
    const stderrKept = stderrHeavy - control;
    // Within the budget, the summaries keep at most 8 MiB of stderr; ended attempts keeping theirs would add the 19 MiB the
    // 300 tails take.
    assert.ok(
      stderrKept <= TERMINAL_OUTPUT_BUDGET_BYTES,
      `stderr-heavy runs kept ${(stderrKept / MiB).toFixed(1)} MiB more than the same runs without stderr`,
    );
  });

  it('stores no stderr for a released run whose child exits only after the release', async () => {
    const lingering = 48;
    const h = harness({ exitOnEof: false, maxConcurrent: lingering + 4 });
    const ids: string[] = [];
    for (let i = 0; i < lingering; i++) {
      const index = h.spawner.children.length;
      const { agentId } = h.registry.start({ type: 'general-purpose', description: `lingering ${i}`, prompt: 'p' });
      const child = await prompted(h, index);
      child.writeStderr(stderrOf(i));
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

    for (let i = 0; i < RUNS && (await releasedCount(h, ids)) < lingering; i++)
      await completedRunOn(h, lingering, 'l'.repeat(RETAINED_TEXT_BYTES));
    assert.equal(await releasedCount(h, ids), lingering, 'every lingering run was released');
    const before = await heapUsed();
    for (const child of lingeringChildren) child.exit(0);
    // Shutdown resolves once every run's attempts have closed, so each detach has stored what it keeps.
    await h.registry.shutdown();
    const grown = (await heapUsed()) - before;
    // The 48 children hold 3 MiB of stderr tails between them.
    assert.ok(grown <= 1 * MiB, `the heap grew by ${(grown / MiB).toFixed(1)} MiB once the children exited`);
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

/** Starts a run whose child ends its last turn with `stopReason` and `errorMessage`; resolves once it is published. */
async function endedWith(h: Harness, stopReason: string, errorMessage: string): Promise<string> {
  const index = h.spawner.children.length;
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `run ${index}`, prompt: 'p' });
  const child = await prompted(h, index);
  const message = { role: 'assistant', content: [{ type: 'text', text: '' }], usage, stopReason, errorMessage, timestamp: 1 };
  child.writeStdout(line({ type: 'agent_start' }));
  child.writeStdout(line({ type: 'turn_start' }));
  child.writeStdout(line({ type: 'message_start', message: { ...message, stopReason: 'pending' } }));
  child.writeStdout(line({ type: 'message_end', message }));
  child.writeStdout(line({ type: 'turn_end', message, toolResults: [] }));
  finish(child);
  assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
  return agentId;
}

/** A child-supplied error at the run's reason cap (`MAX_OUTPUT_BYTES`). */
const diagnosticOf = (i: number) => `diagnostic ${i} `.padEnd(MAX_OUTPUT_BYTES, 'd');

describe('a terminal run keeps no stop metadata or failure diagnostics beyond its budgeted output', () => {
  it('clears the stop reason and error message of the transcript of an ended run', async () => {
    const h = harness();
    const failed = await endedWith(h, 'error', diagnosticOf(0));
    assert.equal(h.registry.get(failed)?.state, 'failed');
    assert.equal(h.registry.get(failed)?.transcript.lastStopReason, undefined, 'the failed run keeps no stop reason');
    assert.equal(h.registry.get(failed)?.transcript.lastErrorMessage, undefined, 'the failed run keeps no error message');

    const invalid = await endedWith(h, `bogus${'b'.repeat(256 * 1024)}`, 'not an error');
    assert.equal(h.registry.get(invalid)?.state, 'completed', 'an unrecognized stop reason does not fail the run');
    assert.equal(h.registry.get(invalid)?.transcript.lastStopReason, undefined, 'no unrecognized stop reason is kept');
    assert.equal(h.registry.get(invalid)?.transcript.lastErrorMessage, undefined);
  });

  it('counts the reason of failed runs toward the budget after every completion', async () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < 600; i++) {
      ids.push(await endedWith(h, 'error', diagnosticOf(i)));
      const total = await totalRetained(h, ids);
      assert.ok(total <= TERMINAL_OUTPUT_BUDGET_BYTES, `after failed run ${i}, terminal runs keep ${total} bytes`);
    }
  });

  it('releases the reason of a released failed run in its summary and its view', async () => {
    const h = harness();
    const ids: string[] = [];
    for (let i = 0; i < 600 && (await releasedCount(h, ids)) === 0; i++) ids.push(await endedWith(h, 'error', diagnosticOf(i)));
    assert.ok((await releasedCount(h, ids)) > 0, 'failed runs were released');
    const oldest = ids[0]!;
    const outcome = await h.registry.wait(oldest);
    assert.ok(outcome.kind === 'terminal');
    assert.equal(outcome.summary.status, 'failed', 'the released run stays failed');
    assert.equal(outcome.summary.reason, undefined, 'the released summary keeps no reason');
    assert.equal(h.registry.get(oldest)?.reason, undefined, 'the released run keeps no reason');
    assert.equal(h.registry.get(oldest)?.state, 'failed');
    assert.equal((await h.registry.wait(ids.at(-1)!)).kind, 'terminal');
    const newest = await h.registry.wait(ids.at(-1)!);
    assert.ok(newest.kind === 'terminal' && newest.summary.reason === diagnosticOf(ids.length - 1), 'the newest run keeps its reason');
  });
});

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
    /** Heap growth once `runs` published runs' children wrote `late` and exited, with the test's fake children released. */
    const growthOf = async (late: (i: number) => string): Promise<number> => {
      const h = harness({ exitOnEof: false, maxConcurrent: runs + 4 });
      const ids: string[] = [];
      for (let i = 0; i < runs; i++) {
        ids.push(h.registry.start({ type: 'general-purpose', description: `late ${i}`, prompt: 'p' }).agentId);
        const child = await prompted(h, i);
        answer(child, 'ok');
        finish(child);
      }
      for (const agentId of ids) assert.equal((await h.registry.wait(agentId)).kind, 'terminal');
      assert.equal(await releasedCount(h, ids), 0, 'no run was released');
      const before = await heapUsed();
      for (const [i, child] of h.spawner.children.entries()) {
        assert.ok(!child.exited, 'the child outlasted the drain grace');
        child.writeStderr(late(i));
        child.exit(0);
      }
      await h.registry.shutdown();
      h.spawner.children.length = 0;
      const grown = (await heapUsed()) - before;
      for (const agentId of ids) {
        const outcome = await h.registry.wait(agentId);
        assert.ok(outcome.kind === 'terminal' && outcome.summary.stderrTail === undefined, `${agentId} reports no late stderr`);
      }
      return grown;
    };
    await growthOf(stderrOf);
    const control = await growthOf(() => '');
    const lateStderr = await growthOf(stderrOf);
    // The 48 children's tails take 3 MiB; one tail is 64 KiB.
    const kept = lateStderr - control;
    assert.ok(kept <= 1 * MiB, `late stderr kept ${(kept / MiB).toFixed(2)} MiB more than the same runs without it`);
  });
});
