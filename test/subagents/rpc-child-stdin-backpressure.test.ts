import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, it, mock } from 'node:test';
import * as rpcChild from '../../extensions/subagents/rpc-child.ts';
import {
  RpcTimeoutError,
  SHUTDOWN_WORST_CASE_MS,
  startRpcChild,
  type RpcChild,
  type RpcChildOptions,
} from '../../extensions/subagents/rpc-child.ts';
import { waitFor, waitForUnderMockTimers } from '../helpers/wait.ts';
import { asSpawn } from './fixtures/fake-child.ts';

const ONE_MIB = 1024 * 1024;
const exported = rpcChild as Record<string, unknown>;
const numberOr = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback);
// Sizing falls back to the contract's example values so the behavior tests fail on behavior, not on a missing export.
const CAP = numberOr(exported.MAX_PENDING_STDIN_BYTES, 4 * ONE_MIB);
const DRAIN_TIMEOUT_MS = numberOr(exported.STDIN_DRAIN_TIMEOUT_MS, 30_000);
/** Longer than any deadline here, so a rejection can only come from the stdin limits. */
const LONG_TIMEOUT_MS = 100 * DRAIN_TIMEOUT_MS;
const STDIN_FULL = 'steer request rejected: child stdin is full';

/**
 * A child process whose stdin accepts writes but never drains until `drain()`: its write callback is held, so Node
 * buffers every later chunk and `write()` returns false past the small high-water mark.
 */
function stalledProcess() {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const held: Array<() => void> = [];
  let draining = false;
  let exited = false;
  const signals: string[] = [];
  let bytesWritten = 0;
  const written: string[] = [];
  const stdin = new Writable({
    highWaterMark: 1024,
    write(_chunk, _encoding, callback) {
      if (draining) callback();
      else held.push(callback);
    },
  });
  const write = stdin.write.bind(stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
  stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
    bytesWritten += Buffer.byteLength(chunk as string);
    written.push(String(chunk));
    return write(chunk, ...rest);
  }) as typeof stdin.write;
  const exit = (signal: NodeJS.Signals) => {
    if (exited) return;
    exited = true;
    proc.emit('exit', null, signal);
    stdout.end();
    stderr.end();
    stdin.destroy();
    setImmediate(() => proc.emit('close', null, signal));
  };
  Object.assign(proc, {
    pid: 4242,
    stdin,
    stdout,
    stderr,
    kill(signal: NodeJS.Signals = 'SIGTERM') {
      signals.push(signal);
      exit(signal);
      return true;
    },
  });
  return {
    spawn: asSpawn(() => proc),
    signals,
    /** Every byte handed to `stdin.write`; with nothing drained, all of it is pending. */
    /** The parsed records handed to `stdin.write`, in order. */
    records: () => written.map((line) => JSON.parse(line) as Record<string, unknown>),
    get bytesWritten() {
      return bytesWritten;
    },
    drain() {
      draining = true;
      for (const callback of held.splice(0)) callback();
    },
    writeStdout: (records: unknown[]) => stdout.write(records.map((record) => `${JSON.stringify(record)}\n`).join('')),
  };
}

const started: RpcChild[] = [];
afterEach(async () => {
  mock.timers.reset();
  await Promise.all(started.splice(0).map((child) => child.shutdown()));
});

function start(fake: ReturnType<typeof stalledProcess>, options: Partial<RpcChildOptions> = {}): RpcChild {
  const child = startRpcChild({ command: 'fake-pi', args: [], spawn: fake.spawn, requestTimeoutMs: LONG_TIMEOUT_MS, ...options });
  started.push(child);
  return child;
}

/** Settles to the rejection, or to `undefined` while the request is still pending or resolved. */
function track(promise: Promise<unknown>): { readonly error: Error | undefined; readonly settled: boolean } {
  let error: Error | undefined;
  let settled = false;
  promise.then(
    () => (settled = true),
    (reason: Error) => {
      settled = true;
      error = reason;
    },
  );
  return {
    get error() {
      return error;
    },
    get settled() {
      return settled;
    },
  };
}

/** Settles like `promise`, or resolves after a second, so a request that is written and left waiting fails the assertion fast. */
function soon<T>(promise: Promise<T>): Promise<T | 'still pending'> {
  promise.catch(() => {});
  return Promise.race([promise, new Promise<'still pending'>((resolve) => setTimeout(() => resolve('still pending'), 1_000))]);
}

const steer = (size: number) => ({ type: 'steer', message: 'a'.repeat(size) });

describe('the stdin limits', () => {
  it('export MAX_PENDING_STDIN_BYTES, at least the input budget, and STDIN_DRAIN_TIMEOUT_MS', () => {
    assert.equal(typeof exported.MAX_PENDING_STDIN_BYTES, 'number');
    assert.ok((exported.MAX_PENDING_STDIN_BYTES as number) >= ONE_MIB, 'the cap admits a message at the input budget');
    assert.equal(typeof exported.STDIN_DRAIN_TIMEOUT_MS, 'number');
    assert.ok(Number.isFinite(exported.STDIN_DRAIN_TIMEOUT_MS) && (exported.STDIN_DRAIN_TIMEOUT_MS as number) > 0);
  });
});

describe('a request that would push pending stdin bytes over the cap', () => {
  it('is rejected with a fixed error and not written, while the earlier request stays pending', async () => {
    const fake = stalledProcess();
    const child = start(fake);
    const first = track(child.request(steer(Math.floor(CAP * 0.6))));
    const written = fake.bytesWritten;
    assert.ok(written > 0, 'the first request was written');
    await assert.rejects(soon(child.request(steer(Math.floor(CAP * 0.6)))), { message: STDIN_FULL });
    assert.equal(fake.bytesWritten, written, 'the second request was not written');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(first.settled, false, 'the first request is still waiting for its response');
  });

  it('bounds the bytes many small pipelined requests can queue on a stalled stdin', async () => {
    const fake = stalledProcess();
    const child = start(fake);
    const outcomes = Array.from({ length: Math.ceil((2 * CAP) / (64 * 1024)) }, () => track(child.request(steer(64 * 1024))));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(fake.bytesWritten <= CAP, `${fake.bytesWritten} bytes are queued on stdin, over ${CAP}`);
    assert.ok(
      outcomes.some((outcome) => outcome.error?.message === STDIN_FULL),
      'a request past the cap is rejected',
    );
  });

  it('counts the bytes of a request that timed out, since they stay queued on stdin', async () => {
    const fake = stalledProcess();
    const child = start(fake);
    await assert.rejects(child.request(steer(Math.floor(CAP * 0.6)), { timeoutMs: 10 }), RpcTimeoutError);
    const written = fake.bytesWritten;
    await assert.rejects(soon(child.request(steer(Math.floor(CAP * 0.6)))), { message: STDIN_FULL });
    assert.equal(fake.bytesWritten, written, 'the later request was not written');
  });

  it('admits a new request once stdin drains', async () => {
    const fake = stalledProcess();
    const child = start(fake);
    void child.request(steer(Math.floor(CAP * 0.6))).catch(() => {});
    fake.drain();
    await waitFor(() => true, 'a turn');
    const written = fake.bytesWritten;
    void child.request(steer(Math.floor(CAP * 0.6))).catch(() => {});
    assert.ok(fake.bytesWritten > written, 'the request after the drain was written');
  });
});

/** Advances mocked time in steps so that timers each step schedules also fire. */
async function advance(ms: number): Promise<void> {
  const step = 50;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    mock.timers.tick(Math.min(step, ms - elapsed));
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('a child whose stdin does not drain in time', () => {
  it('is stopped through the shutdown path after STDIN_DRAIN_TIMEOUT_MS, rejecting its pending requests', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const fake = stalledProcess();
    const child = start(fake);
    const pending = track(child.request(steer(64 * 1024)));
    let exited = false;
    void child.exited.then(() => (exited = true));
    await advance(DRAIN_TIMEOUT_MS + 10);
    await waitForUnderMockTimers(() => pending.settled, 'the pending request to settle');
    assert.ok(pending.error, 'the pending request was rejected');
    assert.ok(!(pending.error instanceof RpcTimeoutError), 'the rejection is the stalled stdin, not the request timeout');
    await advance(SHUTDOWN_WORST_CASE_MS + 100);
    assert.ok(fake.signals.length > 0, 'the child was signalled');
    await waitForUnderMockTimers(() => exited, 'the child to exit');
  });

  it('is left running when stdin drains before the deadline', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const fake = stalledProcess();
    const child = start(fake);
    const pending = track(child.request(steer(64 * 1024)));
    await advance(DRAIN_TIMEOUT_MS / 2);
    fake.drain();
    await advance(DRAIN_TIMEOUT_MS + SHUTDOWN_WORST_CASE_MS);
    assert.deepEqual(fake.signals, [], 'the child was not signalled');
    assert.equal(pending.settled, false, 'the request still waits for its response');
  });
});

describe('dialog cancellations on a stalled stdin', () => {
  // The child chooses a dialog id and the cancellation echoes it, so a few large ids are as costly as many requests.
  const ID_BYTES = 512 * 1024;
  const dialogs = () =>
    Array.from({ length: Math.ceil(CAP / ID_BYTES) + 4 }, (_, i) => ({
      type: 'extension_ui_request',
      id: `${i}`.padEnd(ID_BYTES, 'i'),
      method: 'confirm',
      title: 't',
    }));

  it('stay within the pending-byte cap when answered at once, and the refused answer stops the child long before the drain deadline', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const fake = stalledProcess();
    const child = start(fake);
    let exited = false;
    void child.exited.then(() => (exited = true));
    const records = dialogs();
    fake.writeStdout(records);
    await waitForUnderMockTimers(
      () => fake.records().filter((record) => record.type === 'extension_ui_response').length > 0,
      'a dialog answer to be written',
    );
    await advance(SHUTDOWN_WORST_CASE_MS + 100);
    assert.ok(SHUTDOWN_WORST_CASE_MS + 100 < DRAIN_TIMEOUT_MS, 'the drain watchdog cannot have fired');
    const answers = fake.records().filter((record) => record.type === 'extension_ui_response');
    assert.ok(answers.length > 0 && answers.length < records.length, `${answers.length} of ${records.length} dialogs were answered`);
    assert.deepEqual(
      answers[0],
      { type: 'extension_ui_response', id: records[0]!.id, cancelled: true },
      'the first answer is the cancellation',
    );
    assert.ok(fake.bytesWritten <= CAP, `${fake.bytesWritten} bytes are queued on stdin, over ${CAP}`);
    assert.ok(fake.signals.length > 0, 'the child that cannot receive its answer was signalled');
    await waitForUnderMockTimers(() => exited, 'the child to exit');
  });

  it('stay within the pending-byte cap when a close cancels open dialogs', async () => {
    const fake = stalledProcess();
    let asked = 0;
    const child = start(fake, {
      onUiRequest: () => {
        asked++;
        return new Promise(() => {});
      },
    });
    const records = dialogs();
    fake.writeStdout(records);
    await waitFor(() => asked === records.length, 'every dialog to reach the handler');
    assert.equal(fake.bytesWritten, 0);
    void child.close();
    assert.ok(fake.bytesWritten <= CAP, `${fake.bytesWritten} bytes are queued on stdin, over ${CAP}`);
  });
});
