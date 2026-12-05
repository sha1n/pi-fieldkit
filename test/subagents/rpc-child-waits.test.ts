import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import {
  DEFAULT_SIGTERM_GRACE_MS,
  DEFAULT_STDIN_CLOSE_GRACE_MS,
  KILL_CONFIRM_MS,
  SHUTDOWN_SIGKILL_DELAY_MS,
  SHUTDOWN_SIGTERM_DELAY_MS,
  SHUTDOWN_STDIO_DRAIN_MS,
  SHUTDOWN_WORST_CASE_MS,
  startRpcChild,
  type ChildExit,
  type RpcChild,
} from '../../extensions/subagents/rpc-child.ts';
import { fakeSpawner, flush, type FakeBehaviour, type FakeChild } from './fixtures/fake-child.ts';
import { current } from '../helpers/current.ts';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }));
afterEach(() => mock.timers.reset());

/**
 * Advances the mocked clock to `at` one millisecond at a time, so that each timer fires at its own
 * time and timers it sets are honoured, letting stream and promise callbacks run along the way.
 */
async function advanceTo(at: number): Promise<void> {
  while (Date.now() < at) {
    mock.timers.tick(1);
    if (Date.now() % 10 === 0) await flush(1);
  }
  await flush();
}

const DEFAULT_SIGKILL_AT = DEFAULT_STDIN_CLOSE_GRACE_MS + DEFAULT_SIGTERM_GRACE_MS;

interface Harness {
  child: RpcChild;
  fake: FakeChild;
  unconfirmed: number[];
  settled: { exit?: ChildExit; at?: number };
}

async function harness(behaviour: FakeBehaviour, maxLineBytes?: number): Promise<Harness> {
  const spawner = fakeSpawner(behaviour);
  const unconfirmed: number[] = [];
  const child = startRpcChild({
    command: 'fake-pi',
    args: [],
    spawn: spawner.spawn,
    maxLineBytes,
    onExitUnconfirmed: () => unconfirmed.push(Date.now()),
  });
  const settled: Harness['settled'] = {};
  void child.exited.then((exit) => {
    settled.exit = exit;
    settled.at = Date.now();
  });
  await flush();
  return { child, fake: spawner.children[0], unconfirmed, settled };
}

const signals = (fake: FakeChild) => fake.log.filter((entry) => entry.what.startsWith('signal:'));
const signalTimes = (fake: FakeChild) => signals(fake).map((entry) => `${entry.what}@${entry.at}`);

/** A child that ignores the abort, stdin EOF, and SIGTERM, and holds its pipes after SIGKILL. */
const STUBBORN: FakeBehaviour = { honourAbort: false, holdPipesAfterKill: true };

describe('close deadlines (#29)', () => {
  it('a fresh close sends SIGTERM and SIGKILL exactly at their grace periods, not earlier', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS - 1);
    assert.deepEqual(signals(h.fake), [], 'no signal before the stdin grace');
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS);
    assert.deepEqual(signalTimes(h.fake), [`signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`]);
    await advanceTo(DEFAULT_SIGKILL_AT - 1);
    assert.equal(signals(h.fake).length, 1, 'no SIGKILL before the SIGTERM grace');
    await advanceTo(DEFAULT_SIGKILL_AT);
    assert.deepEqual(signalTimes(h.fake), [`signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`, `signal:SIGKILL@${DEFAULT_SIGKILL_AT}`]);
  });

  it('a close whose child never exits after SIGKILL reports it once and keeps waiting', async () => {
    const h = await harness({ ...STUBBORN, exitOnSigkill: false });
    void h.child.close();
    await advanceTo(DEFAULT_SIGKILL_AT + KILL_CONFIRM_MS - 1);
    assert.deepEqual(h.unconfirmed, []);
    await advanceTo(DEFAULT_SIGKILL_AT + KILL_CONFIRM_MS);
    assert.deepEqual(h.unconfirmed, [DEFAULT_SIGKILL_AT + KILL_CONFIRM_MS]);
    await advanceTo(60_000);
    assert.equal(h.settled.exit, undefined, 'the close still waits: the process may be alive');
    assert.equal(h.unconfirmed.length, 1);
    assert.equal(signals(h.fake).length, 2, 'no signal is repeated');

    h.fake.exit(0);
    await flush();
    assert.deepEqual(h.settled.exit, { code: 0, signal: null });
  });
});

describe('shutdown deadlines (#29)', () => {
  it('a fresh shutdown aborts, closes stdin, and escalates exactly at the shutdown deadlines', async () => {
    const h = await harness(STUBBORN);
    void h.child.shutdown();
    await flush();
    const order = h.fake.log.map((entry) => entry.what);
    assert.ok(order.indexOf('command:abort') < order.indexOf('stdin-eof'), order.join(', '));
    await advanceTo(SHUTDOWN_SIGTERM_DELAY_MS - 1);
    assert.deepEqual(signals(h.fake), []);
    await advanceTo(SHUTDOWN_SIGTERM_DELAY_MS);
    await advanceTo(SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS - 1);
    assert.deepEqual(signalTimes(h.fake), [`signal:SIGTERM@${SHUTDOWN_SIGTERM_DELAY_MS}`]);
    await advanceTo(SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS);
    assert.equal(signals(h.fake).at(-1)?.what, 'signal:SIGKILL');
    await advanceTo(SHUTDOWN_WORST_CASE_MS - 1);
    assert.equal(h.settled.exit, undefined, 'the pipes are still draining');
    await advanceTo(SHUTDOWN_WORST_CASE_MS);
    assert.equal(h.settled.at, SHUTDOWN_WORST_CASE_MS);
    assert.equal(current(() => h.settled.exit)?.signal, 'SIGKILL');
  });

  it('a shutdown of a child that never exits resolves at the worst case as unconfirmed, reporting it once', async () => {
    const h = await harness({ ...STUBBORN, exitOnSigkill: false });
    void h.child.shutdown();
    await advanceTo(SHUTDOWN_WORST_CASE_MS - 1);
    assert.equal(h.settled.exit, undefined);
    await advanceTo(SHUTDOWN_WORST_CASE_MS);
    assert.equal(h.settled.at, SHUTDOWN_WORST_CASE_MS);
    assert.equal(current(() => h.settled.exit)?.unconfirmed, true);
    assert.deepEqual(h.unconfirmed, [SHUTDOWN_WORST_CASE_MS]);
    assert.deepEqual(
      signals(h.fake).map((entry) => entry.what),
      ['signal:SIGTERM', 'signal:SIGKILL'],
    );
  });

  it('a shutdown early in a close moves SIGTERM to the shutdown deadline', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(500);
    void h.child.shutdown();
    await advanceTo(500 + SHUTDOWN_SIGTERM_DELAY_MS - 1);
    assert.deepEqual(signals(h.fake), []);
    await advanceTo(500 + SHUTDOWN_SIGTERM_DELAY_MS);
    await advanceTo(500 + SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS);
    assert.deepEqual(signalTimes(h.fake), [
      `signal:SIGTERM@${500 + SHUTDOWN_SIGTERM_DELAY_MS}`,
      `signal:SIGKILL@${500 + SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS}`,
    ]);
  });

  it('a shutdown late in a close keeps the earlier SIGTERM deadline of the close', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(2_500);
    void h.child.shutdown();
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS - 1);
    assert.deepEqual(signals(h.fake), [], 'no signal before the deadline the close already had');
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS);
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS - 1);
    assert.deepEqual(signalTimes(h.fake), [`signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`]);
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS);
    assert.deepEqual(signalTimes(h.fake), [
      `signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`,
      `signal:SIGKILL@${DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS}`,
    ]);
  });

  it('a shutdown after SIGTERM counts the SIGKILL delay from the SIGTERM already sent', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(3_500);
    void h.child.shutdown();
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS - 1);
    assert.equal(signals(h.fake).length, 1);
    await advanceTo(DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS);
    assert.deepEqual(signalTimes(h.fake), [
      `signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`,
      `signal:SIGKILL@${DEFAULT_STDIN_CLOSE_GRACE_MS + SHUTDOWN_SIGKILL_DELAY_MS}`,
    ]);
  });

  it('a shutdown long after SIGTERM sends SIGKILL at once, and no signal twice', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(6_000);
    void h.child.shutdown();
    await advanceTo(6_000);
    assert.deepEqual(signalTimes(h.fake), [`signal:SIGTERM@${DEFAULT_STDIN_CLOSE_GRACE_MS}`, 'signal:SIGKILL@6000']);
    await advanceTo(6_000 + SHUTDOWN_STDIO_DRAIN_MS);
    assert.equal(h.settled.at, 6_000 + SHUTDOWN_STDIO_DRAIN_MS);
  });

  it('a shutdown during the stdio drain of a close ends the drain at the shutdown drain after the exit', async () => {
    const h = await harness(STUBBORN);
    void h.child.close();
    await advanceTo(DEFAULT_SIGKILL_AT);
    assert.equal(h.fake.exited, true);
    await advanceTo(DEFAULT_SIGKILL_AT + 100);
    void h.child.shutdown();
    await advanceTo(DEFAULT_SIGKILL_AT + SHUTDOWN_STDIO_DRAIN_MS - 1);
    assert.equal(h.settled.exit, undefined);
    await advanceTo(DEFAULT_SIGKILL_AT + SHUTDOWN_STDIO_DRAIN_MS);
    assert.equal(h.settled.at, DEFAULT_SIGKILL_AT + SHUTDOWN_STDIO_DRAIN_MS);
    assert.equal(signals(h.fake).length, 2, 'no signal after the exit');
  });

  it('a shutdown after an unconfirmed SIGKILL of a close gives up at once', async () => {
    const h = await harness({ ...STUBBORN, exitOnSigkill: false });
    void h.child.close();
    await advanceTo(10_000);
    assert.equal(h.unconfirmed.length, 1);
    void h.child.shutdown();
    await advanceTo(10_000);
    assert.equal(h.settled.at, 10_000);
    assert.equal(h.settled.exit?.unconfirmed, true);
    assert.equal(h.unconfirmed.length, 1, 'reported once');
    assert.equal(signals(h.fake).length, 2, 'SIGKILL is not repeated');
  });

  it('a shutdown after a stdout overflow joins its escalation: one SIGTERM, SIGKILL at the shutdown delay', async () => {
    const h = await harness(STUBBORN, 64);
    h.fake.writeStdout(`${'x'.repeat(256)}\n`);
    await flush();
    assert.deepEqual(signalTimes(h.fake), ['signal:SIGTERM@0'], 'the overflow sends SIGTERM at once');
    await advanceTo(500);
    void h.child.shutdown();
    await advanceTo(SHUTDOWN_SIGKILL_DELAY_MS - 1);
    assert.equal(signals(h.fake).length, 1);
    await advanceTo(SHUTDOWN_SIGKILL_DELAY_MS + SHUTDOWN_STDIO_DRAIN_MS);
    assert.deepEqual(signalTimes(h.fake), ['signal:SIGTERM@0', `signal:SIGKILL@${SHUTDOWN_SIGKILL_DELAY_MS}`]);
    assert.equal(h.settled.at, SHUTDOWN_SIGKILL_DELAY_MS + SHUTDOWN_STDIO_DRAIN_MS);
    assert.match(h.settled.exit?.error?.message ?? '', /./, 'the exit carries the overflow error');
    assert.ok(!h.fake.log.some((entry) => entry.what === 'command:abort'), 'stdin had already ended');
  });

  it('a shutdown settles exactly at its cutoff when the exit is seen but close never arrives', async () => {
    const h = await harness({ ...STUBBORN, closeAfterExit: false });
    let processExitAt: number | undefined;
    void h.child.processExit.then(() => (processExitAt = Date.now()));
    let shutdown: { exit?: ChildExit; at?: number } = {};
    void h.child.shutdown().then((exit) => (shutdown = { exit, at: Date.now() }));
    await advanceTo(SHUTDOWN_WORST_CASE_MS - 1);
    assert.equal(processExitAt, SHUTDOWN_SIGTERM_DELAY_MS + SHUTDOWN_SIGKILL_DELAY_MS);
    assert.equal(shutdown.exit, undefined);
    await advanceTo(SHUTDOWN_WORST_CASE_MS);
    assert.equal(shutdown.at, SHUTDOWN_WORST_CASE_MS);
    assert.deepEqual(shutdown.exit, { code: null, signal: 'SIGKILL' });
    assert.equal(h.settled.exit, undefined, '`exited` still waits for close, as it publishes every record');
  });

  it('reports an unconfirmed child before the shutdown result is seen, even when the cutoff fires first', async () => {
    // Real timers: Node runs promise callbacks between timers due at the same time, which mocked timers do not.
    mock.timers.reset();
    const spawner = fakeSpawner({ ...STUBBORN, exitOnSigkill: false });
    let reported = 0;
    const child = startRpcChild({
      command: 'fake-pi',
      args: [],
      spawn: spawner.spawn,
      stdinCloseGraceMs: 10,
      sigtermGraceMs: 10,
      onExitUnconfirmed: () => reported++,
    });
    const result = await child.shutdown();
    assert.equal(result.unconfirmed, true);
    assert.equal(reported, 1, 'the child was reported before its result was delivered');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reported, 1, 'reported once');
  });
});
