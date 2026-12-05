import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { after, describe, it } from 'node:test';
import { startRpcChild, type ChildExit, type RpcChild, type RpcEvent } from '../../extensions/subagents/rpc-child.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

const started: RpcChild[] = [];

after(() => {
  for (const child of started) {
    if (child.pid !== undefined && isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** A child process whose stdout chunk boundaries the test controls exactly. */
function fakeChild() {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  stdin.resume();
  const stdout = Object.assign(new EventEmitter(), { destroy: () => {}, pause: () => {}, resume: () => {} });
  const stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
  Object.assign(proc, { stdin, stdout, stderr, pid: 424242, kill: () => true });
  const spawn = asSpawn(() => proc);
  return {
    spawn,
    write: (text: string) => stdout.emit('data', Buffer.from(text)),
    end: () => stdout.emit('end'),
    exit: (code: number) => {
      proc.emit('exit', code, null);
      proc.emit('close', code, null);
    },
  };
}

const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => `{"type":"e","i":${from + k}}\n`).join('');

describe('stdout dispatch batching', () => {
  it('yields to the event loop after at most 256 records of one chunk', async () => {
    const fake = fakeChild();
    const indexes: number[] = [];
    let deliveredWhenImmediateRan: number | undefined;
    const child = startRpcChild({
      command: 'pi',
      args: [],
      spawn: fake.spawn,
      onEvent: (event) => {
        if (indexes.length === 0) setImmediate(() => (deliveredWhenImmediateRan = indexes.length));
        indexes.push(event.i as number);
      },
    });
    fake.write(lines(0, 1000));
    await waitFor(() => indexes.length === 1000, 'all 1000 records', { timeoutMs: 2_000, intervalMs: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(deliveredWhenImmediateRan !== undefined);
    assert.ok(deliveredWhenImmediateRan <= 256, `${deliveredWhenImmediateRan} records were dispatched before the event loop ran`);
    assert.deepEqual(
      indexes,
      Array.from({ length: 1000 }, (_, i) => i),
    );
    fake.exit(0);
    await child.exited;
  });

  it('keeps order across chunks, delivers an unterminated final line, and reports the exit last', async () => {
    const fake = fakeChild();
    const order: Array<number | 'exit'> = [];
    const child = startRpcChild({
      command: 'pi',
      args: [],
      spawn: fake.spawn,
      onEvent: (event) => order.push(event.i as number),
      onExit: () => order.push('exit'),
    });
    fake.write(lines(0, 600));
    fake.write(`${lines(600, 610)}{"type":"e","i":610}`);
    fake.end();
    fake.exit(0);
    await child.exited;
    await waitFor(() => order.includes('exit'), 'the exit event', { timeoutMs: 2_000, intervalMs: 1 });
    assert.deepEqual(order, [...Array.from({ length: 611 }, (_, i) => i), 'exit']);
  });
});

describe('stdout line budget', () => {
  it('fails the child with an error naming the limit instead of buffering an oversized record', async () => {
    const script = `
      process.stdout.write(JSON.stringify({ type: 'before' }) + '\\n');
      process.stdin.once('data', () => {
        process.stdout.write('{"type":"big","pad":"');
        const chunk = 'a'.repeat(512);
        setInterval(() => process.stdout.write(chunk), 1);
      });
    `;
    const events: RpcEvent[] = [];
    const exits: ChildExit[] = [];
    const child = startRpcChild({
      command: process.execPath,
      args: ['-e', script],
      maxLineBytes: 1024,
      onEvent: (event) => events.push(event),
      onExit: (exit) => exits.push(exit),
      requestTimeoutMs: 10_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    });
    started.push(child);
    // Records not yet delivered when the limit trips are discarded, so the child starts the oversized record
    // only after the parent has delivered 'before' and sent the request.
    await waitFor(() => events.length === 1, "the 'before' event", { timeoutMs: 20_000 });
    const request = child.request({ type: 'prompt', message: 'go' });
    request.catch(() => {});

    await within(
      assert.rejects(request, (error: Error) => /\b1024 bytes\b/.test(error.message)),
      3000,
      'the pending request',
    );
    const exit = await within(child.exited, 3000, 'the child exit');
    assert.ok(exit.error instanceof Error);
    assert.match(exit.error.message, /\b1024 bytes\b/);
    assert.match(exit.error.message, /line/i);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].error?.message, exit.error.message);
    assert.deepEqual(
      events.map((event) => event.type),
      ['before'],
    );
    assert.equal(isAlive(child.pid!), false);
  });
});
