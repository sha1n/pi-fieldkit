import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, describe, it } from 'node:test';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { waitFor } from './fixtures/fake-child.ts';
import {
  answer,
  assertText,
  bytes,
  completedRun,
  createRetentionHarness,
  finalText,
  finish,
  line,
  prompted,
  RELEASED_OUTPUT_TEXT,
  releasedCount,
  retainedBytes,
  RETAINED_TEXT_BYTES,
  RUNS,
  TERMINAL_OUTPUT_BUDGET_BYTES,
  totalRetained,
  usage,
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

describe('terminal runs share a bounded output budget', () => {
  it('keeps the output of sequential terminal runs within the budget, releasing the oldest first', async () => {
    const h = harness({ withSession: true });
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
    const h = harness({ withSession: true });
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
