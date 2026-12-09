import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { createRegistry } from '../../extensions/subagents/registry.ts';
import * as runModule from '../../extensions/subagents/run.ts';
import { createRun, type Run, type RunOptions } from '../../extensions/subagents/run.ts';
import type { UiDialogResult } from '../../extensions/subagents/rpc-child.ts';
import { sessionHeaderLine } from './fixtures/existing-file.ts';
import { waitForUnderMockTimers } from '../helpers/wait.ts';
import { fakeSpawner, flush, waitForState, type FakeBehaviour, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';

const MINUTE = 60_000;
/** The test override: whole minutes, so that the reason derived from it reads like the default's. */
const TIMEOUT_MS = 2 * MINUTE;
const reasonFor = (minutes: number) => `stopped after ${minutes} minutes without activity`;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
afterEach(() => mock.timers.reset());

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-inactivity-')));
  tempDirs.push(dir);
  return dir;
}

/** Advances mocked time in one step and lets the stream, promise, and immediate callbacks it causes run. */
async function advance(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await flush(10);
}

/** Flushes until `condition` holds or a bounded number of rounds passed, so a failing expectation fails fast. */
async function briefly(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await flush(1);
}

interface Harness {
  run: Run;
  spawner: FakeSpawner;
  sessionDir: string;
}

// `inactivityTimeoutMs` is the internal option the contract adds; spread from a widened object until it exists.
function harness(
  extra: Partial<RunOptions> & { inactivityTimeoutMs?: number } = { inactivityTimeoutMs: TIMEOUT_MS },
  behaviour: FakeBehaviour = {},
): Harness {
  const sessionDir = tempDir();
  const spawner = fakeSpawner({ exitOnEof: true, sessionDir, ...behaviour });
  const options: RunOptions = {
    agentId: 'a1b2c3',
    type: 'general-purpose',
    description: 'inactivity test run',
    prompt: 'do the task',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: tempDir(),
    sessionDir,
    buildLaunch: () => ({ command: 'fake-pi', args: [], cwd: import.meta.dirname }),
    spawn: spawner.spawn,
    requestTimeoutMs: 30_000,
    abortGraceMs: 5_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    ...extra,
  };
  return { run: createRun(options), spawner, sessionDir };
}

const runningState = (run: Run) => waitForUnderMockTimers(() => run.state === 'running', 'the run to be running');
const latest = (spawner: FakeSpawner): FakeChild => spawner.children.at(-1)!;
const commandTypes = (child: FakeChild) => child.commands.map((command) => command.type);
const event = (type: string) => `${JSON.stringify({ type })}\n`;

async function started(extra?: Parameters<typeof harness>[0], behaviour?: FakeBehaviour): Promise<Harness & { child: FakeChild }> {
  const h = harness(extra, behaviour);
  h.run.start();
  await runningState(h.run);
  return { ...h, child: latest(h.spawner) };
}

/** Advances to just before the timeout, asserts the run is alive, then past it. */
async function expectExpiryAfter(h: { run: Run; child: FakeChild }, ms: number, minutes: number): Promise<void> {
  await advance(ms - 1);
  assert.equal(h.run.state, 'running', 'the run stopped before the inactivity timeout');
  assert.ok(!commandTypes(h.child).includes('abort'), 'abort was sent before the inactivity timeout');
  await advance(1);
  await briefly(() => h.run.state !== 'running');
  assert.equal(h.run.state, 'stopped');
  assert.equal(h.run.reason, reasonFor(minutes));
}

describe('a running subagent that stays silent is stopped after the inactivity timeout', () => {
  it('defaults to 30 minutes', () => {
    assert.equal((runModule as Record<string, unknown>).DEFAULT_INACTIVITY_TIMEOUT_MS, 30 * MINUTE);
  });

  it('stops an acknowledged run that emits nothing after 30 minutes by default, with the fixed reason', async () => {
    const h = await started({});
    await expectExpiryAfter(h, 30 * MINUTE, 30);
    assert.equal(reasonFor(30), 'stopped after 30 minutes without activity');
  });

  it('stops through the abort request, and the child that settles on it ends the run as stopped', async () => {
    const h = await started();
    await expectExpiryAfter(h, TIMEOUT_MS, 2);
    assert.ok(commandTypes(h.child).includes('abort'), 'the expiry did not send an abort request');
    await h.run.whenClosed();
    assert.ok(h.child.exited, 'the child was not closed');
  });

  it('a child that ignores the abort is ended after the abort grace, with the inactivity reason', async () => {
    const h = await started({ inactivityTimeoutMs: TIMEOUT_MS, abortGraceMs: 5_000 }, { honourAbort: false });
    await advance(TIMEOUT_MS);
    await flush(10);
    assert.ok(commandTypes(h.child).includes('abort'), 'the expiry did not send an abort request');
    assert.equal(h.run.state, 'running', 'the stop must wait the abort grace');
    await advance(5_000);
    await briefly(() => h.run.state === 'stopped');
    assert.equal(h.run.state, 'stopped');
    assert.equal(h.run.reason, reasonFor(2));
  });

  it('every typed event resets the timer, so a run with periodic events outlives the timeout', async () => {
    const h = await started();
    // Event types the transcript applies and ones it does not know: each one counts as activity.
    const types = ['message_update', 'tool_execution_update', 'turn_start', 'some_future_event'];
    for (let i = 0; i < 8; i++) {
      await advance(TIMEOUT_MS - 10_000);
      assert.equal(h.run.state, 'running', `stopped after ${i} events despite activity`);
      h.child.writeStdout(event(types[i % types.length]));
      await flush(10);
    }
    assert.ok(!commandTypes(h.child).includes('abort'));
    await expectExpiryAfter(h, TIMEOUT_MS, 2);
  });

  it('a typed event whose transcript handling throws still counts as activity', async () => {
    const h = await started();
    await advance(TIMEOUT_MS - 10_000);
    // String() of an object whose toString and valueOf are not callable throws while the transcript records the error.
    h.child.writeStdout(
      `${JSON.stringify({ type: 'extension_error', extensionPath: 'x.ts', event: 'tool_call', error: { toString: 1, valueOf: 1 } })}\n`,
    );
    await flush(10);
    await advance(10_000);
    assert.equal(h.run.state, 'running', 'the event did not re-arm the timer');
    assert.ok(!commandTypes(h.child).includes('abort'), 'abort was sent although the child was active');
    await expectExpiryAfter(h, TIMEOUT_MS - 10_000, 2);
  });

  it('stderr output, unparsable lines and untyped records do not reset the timer', async () => {
    const h = await started();
    const stderr = (h.child as unknown as { process: { stderr: NodeJS.WritableStream } }).process.stderr;
    for (let i = 0; i < 3; i++) {
      await advance(30_000);
      stderr.write(`progress ${i}\n`);
      h.child.writeStdout('not json\n');
      h.child.writeStdout(`${JSON.stringify({ kind: 'no type' })}\n`);
      h.child.writeStdout(`${JSON.stringify({ type: 42 })}\n`);
      await flush(10);
    }
    await expectExpiryAfter(h, TIMEOUT_MS - 90_000, 2);
  });

  it('a response that matches no request does not reset the timer', async () => {
    const h = await started();
    await advance(TIMEOUT_MS / 2);
    h.child.writeStdout(`${JSON.stringify({ type: 'response', id: 'req-999', command: 'prompt', success: true })}\n`);
    await flush(10);
    await expectExpiryAfter(h, TIMEOUT_MS / 2, 2);
  });

  it('a pending dialog suspends the timer, which is re-armed in full when the dialog settles', async () => {
    let answer!: (result: UiDialogResult) => void;
    const h = await started({
      inactivityTimeoutMs: TIMEOUT_MS,
      onUiRequest: () => new Promise<UiDialogResult>((resolve) => (answer = resolve)),
    });
    await advance(MINUTE);
    h.child.writeStdout(`${JSON.stringify({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Proceed?' })}\n`);
    await flush(10);
    assert.ok(answer, 'the dialog did not reach onUiRequest');
    await advance(10 * TIMEOUT_MS);
    assert.equal(h.run.state, 'running', 'the run was stopped while a dialog was pending');
    assert.ok(!commandTypes(h.child).includes('abort'));
    answer({ confirmed: true });
    await flush(10);
    await expectExpiryAfter(h, TIMEOUT_MS, 2);
  });

  it('stays suspended while any of several dialogs is pending', async () => {
    const answers: Array<(result: UiDialogResult) => void> = [];
    const h = await started({
      inactivityTimeoutMs: TIMEOUT_MS,
      onUiRequest: () => new Promise<UiDialogResult>((resolve) => answers.push(resolve)),
    });
    h.child.writeStdout(`${JSON.stringify({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'One?' })}\n`);
    h.child.writeStdout(`${JSON.stringify({ type: 'extension_ui_request', id: 'd2', method: 'input', title: 'Two?' })}\n`);
    await flush(10);
    assert.equal(answers.length, 2);
    await advance(10 * TIMEOUT_MS);
    assert.equal(h.run.state, 'running', 'the run was stopped while dialogs were pending');
    answers[0]({ confirmed: true });
    await flush(10);
    await advance(10 * TIMEOUT_MS);
    assert.equal(h.run.state, 'running', 'the run was stopped while the second dialog was pending');
    answers[1]({ value: 'x' });
    await flush(10);
    await expectExpiryAfter(h, TIMEOUT_MS, 2);
  });

  it('a dialog that rejects also re-arms the timer', async () => {
    let fail!: (error: Error) => void;
    const h = await started({
      inactivityTimeoutMs: TIMEOUT_MS,
      onUiRequest: () => new Promise<UiDialogResult>((_, reject) => (fail = reject)),
    });
    h.child.writeStdout(`${JSON.stringify({ type: 'extension_ui_request', id: 'd1', method: 'select', title: 'Pick' })}\n`);
    await flush(10);
    await advance(10 * TIMEOUT_MS);
    assert.equal(h.run.state, 'running');
    fail(new Error('dialog failed'));
    await flush(10);
    await expectExpiryAfter(h, TIMEOUT_MS, 2);
  });

  it('is cleared when the run ends: a completed run sends no abort after the timeout', async () => {
    const h = await started();
    h.child.settle();
    await waitForUnderMockTimers(() => h.run.state === 'completed', 'the run to complete');
    await advance(10 * TIMEOUT_MS);
    assert.equal(h.run.state, 'completed');
    assert.equal(h.run.reason, undefined);
    assert.ok(!commandTypes(h.child).includes('abort'));
  });

  it('a resumed run gets the same watchdog', async () => {
    const h = await started();
    h.child.settle();
    await waitForUnderMockTimers(() => h.run.state === 'completed', 'the run to complete');
    assert.ok(h.run.sessionFile, 'the run has no session file to resume');
    writeFileSync(h.run.sessionFile, sessionHeaderLine(import.meta.dirname));
    await h.run.whenClosed();
    const resumed = h.run.sendMessage('continue');
    await waitForUnderMockTimers(() => h.spawner.children.length === 2 && h.run.state === 'running', 'the resume to run');
    await resumed;
    await expectExpiryAfter({ run: h.run, child: latest(h.spawner) }, TIMEOUT_MS, 2);
  });

  it('frees its concurrency slot so that a queued run starts', async () => {
    const dir = tempDir();
    const spawner = fakeSpawner({ exitOnEof: true });
    const registry = createRegistry({
      maxConcurrent: 1,
      resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
      runDefaults: { spawn: spawner.spawn, systemPromptDir: dir, inactivityTimeoutMs: TIMEOUT_MS } as Parameters<
        typeof createRegistry
      >[0]['runDefaults'],
      appendEntry: () => {},
      notify: () => {},
      isCurrent: () => true,
    });
    const first = registry.start({ type: 'worker', description: 'stalled', prompt: 'p', background: true }).agentId;
    const second = registry.start({ type: 'worker', description: 'queued', prompt: 'p', background: true }).agentId;
    await waitForState(registry, first, 'running');
    assert.equal(registry.get(second)?.state, 'queued');
    await advance(TIMEOUT_MS);
    await briefly(() => registry.get(first)?.state === 'stopped');
    assert.equal(registry.get(first)?.state, 'stopped');
    assert.equal(registry.get(first)?.reason, reasonFor(2));
    await waitForState(registry, second, 'running').catch(() => {});
    assert.equal(registry.get(second)?.state, 'running', 'the queued run did not start');
    assert.equal(spawner.live(), 1);
  });
});
