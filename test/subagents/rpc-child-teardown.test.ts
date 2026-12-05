import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { startRpcChild, type ChildExit, type RpcChild, type RpcEvent } from '../../extensions/subagents/rpc-child.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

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

/** A child that never exits on its own; the test reads its signals and stdin and writes its stdout. */
function fakeChild(stdout: EventEmitter & { pause(): unknown; resume(): unknown; destroy(): unknown }) {
  const proc = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdinText: string[] = [];
  stdin.on('data', (chunk: Buffer) => stdinText.push(chunk.toString('utf8')));
  const stderr = Object.assign(new EventEmitter(), { destroy: () => {} });
  const signals: NodeJS.Signals[] = [];
  Object.assign(proc, {
    stdin,
    stdout,
    stderr,
    pid: 434343,
    kill: (signal: NodeJS.Signals) => {
      signals.push(signal);
      return true;
    },
  });
  return {
    spawn: asSpawn(() => proc),
    signals,
    stdinText,
    exit: (signal: NodeJS.Signals | null) => {
      proc.emit('exit', null, signal);
      proc.emit('close', null, signal);
    },
  };
}

function emitterStdout() {
  const stdout = Object.assign(new EventEmitter(), { pause: () => {}, resume: () => {}, destroy: () => {} });
  return { stdout, write: (text: string) => stdout.emit('data', Buffer.from(text)) };
}

const oversized = (limit: number) => `{"type":"big","pad":"${'a'.repeat(limit)}"}\n`;

describe('stdout backpressure', () => {
  it('keeps the undelivered backlog bounded under a producer that never stops', async () => {
    const chunkRecords = 1000;
    let produced = 0;
    let delivered = 0;
    let maxBacklog = 0;
    let stopped = false;
    const stdout = new Readable({
      read() {
        if (stopped) {
          this.push(null);
          return;
        }
        maxBacklog = Math.max(maxBacklog, produced - delivered);
        const text = Array.from({ length: chunkRecords }, (_, k) => `{"type":"e","i":${produced + k}}\n`).join('');
        produced += chunkRecords;
        this.push(text);
      },
    });
    const fake = fakeChild(stdout);
    const child = startRpcChild({ command: 'pi', args: [], spawn: fake.spawn, onEvent: () => delivered++ });
    await waitFor(() => delivered >= 50 * chunkRecords, 'delivery of 50 chunks', { timeoutMs: 10_000, intervalMs: 1 });
    stopped = true;
    const bound = 4 * chunkRecords + Math.ceil(stdout.readableHighWaterMark / 20);
    assert.ok(maxBacklog <= bound, `backlog reached ${maxBacklog} records (bound ${bound})`);
    fake.exit(null);
    await child.exited;
  });

  it('pauses stdout again when it is resumed at exit while a descendant keeps writing', async () => {
    const chunkRecords = 1000;
    let produced = 0;
    let delivered = 0;
    let maxBacklog = 0;
    let stopped = false;
    const stdout = new Readable({
      read() {
        setImmediate(() => {
          if (stopped) {
            this.push(null);
            return;
          }
          maxBacklog = Math.max(maxBacklog, produced - delivered);
          const text = Array.from({ length: chunkRecords }, (_, k) => `{"type":"e","i":${produced + k}}\n`).join('');
          produced += chunkRecords;
          this.push(text);
        });
      },
    });
    let pausesAfterResume = 0;
    let resumedAtExit = false;
    let deliveredAtRepause = 0;
    stdout.on('pause', () => {
      if (resumedAtExit && pausesAfterResume++ === 0) deliveredAtRepause = delivered;
    });
    const fake = fakeChild(stdout);
    const proc = fake.spawn('pi', [], {});
    const child = startRpcChild({ command: 'pi', args: [], spawn: fake.spawn, onEvent: () => delivered++ });
    await waitFor(() => stdout.isPaused(), 'the first pause', { intervalMs: 1 });
    proc.emit('exit', 0, null);
    // Node's ChildProcess resumes stdout itself after the exit, outside the RPC client's control.
    setImmediate(() => {
      stdout.resume();
      resumedAtExit = true;
    });
    // Waits on the re-pause and the next chunk rather than a delivery volume: the client destroys stdout
    // STDIO_DRAIN_AFTER_EXIT_MS after the exit, which a loaded runner can reach before a large volume is delivered.
    // Remaining dependency: a stall longer than the real 500 ms drain, which no option overrides, still fails this test.
    await waitFor(() => pausesAfterResume > 0, 'the pause after the exit-time resume', { intervalMs: 1 });
    await waitFor(() => delivered >= deliveredAtRepause + chunkRecords, 'delivery after the re-pause', {
      intervalMs: 1,
    });
    stopped = true;
    const bound = 4 * chunkRecords + Math.ceil(stdout.readableHighWaterMark / 20);
    assert.ok(maxBacklog <= bound, `backlog reached ${maxBacklog} records (bound ${bound})`);
    proc.emit('close', 0, null);
    await child.exited;
  });
});

describe('records before an oversized line', () => {
  it('are discarded when they have not been delivered yet, and the exit carries the error', async () => {
    const { stdout, write } = emitterStdout();
    const fake = fakeChild(stdout);
    const events: RpcEvent[] = [];
    const exits: ChildExit[] = [];
    const child = startRpcChild({
      command: 'pi',
      args: [],
      spawn: fake.spawn,
      maxLineBytes: 64,
      onEvent: (event) => events.push(event),
      onExit: (exit) => exits.push(exit),
    });
    write('{"type":"a"}\n');
    write(`{"type":"b"}\n${oversized(64)}`);
    await sleep(5);
    fake.exit('SIGTERM');
    const exit = await child.exited;
    await waitFor(() => exits.length === 1, 'onExit', { intervalMs: 1 });
    assert.deepEqual(events, []);
    assert.match(exit.error?.message ?? '', /\b64 bytes\b/);
  });
});

describe('teardown after an oversized line', () => {
  it('kills a child that ignores SIGTERM and reports one exit with the limit error', async () => {
    const script = `
      process.on('SIGTERM', () => {});
      process.stdin.resume();
      process.stdout.write('{"type":"big","pad":"' + 'a'.repeat(4096));
      setInterval(() => {}, 1000);
    `;
    const exits: ChildExit[] = [];
    const child = startRpcChild({
      command: process.execPath,
      args: ['-e', script],
      maxLineBytes: 1024,
      onExit: (exit) => exits.push(exit),
      stdinCloseGraceMs: 100,
      sigtermGraceMs: 100,
    });
    started.push(child);
    const exit = await child.exited;
    assert.equal(exit.signal, 'SIGKILL');
    assert.match(exit.error?.message ?? '', /\b1024 bytes\b/);
    await sleep(50);
    assert.equal(exits.length, 1);
    assert.equal(isAlive(child.pid!), false);
  });

  it('escalates once when the overflow arrives during a close', async () => {
    const { stdout, write } = emitterStdout();
    const fake = fakeChild(stdout);
    const exits: ChildExit[] = [];
    const child = startRpcChild({
      command: 'pi',
      args: [],
      spawn: fake.spawn,
      maxLineBytes: 64,
      onExit: (exit) => exits.push(exit),
      stdinCloseGraceMs: 30,
      sigtermGraceMs: 30,
    });
    const closed = child.close();
    write(oversized(64));
    await sleep(200);
    assert.deepEqual(fake.signals, ['SIGTERM', 'SIGKILL']);
    fake.exit('SIGKILL');
    const exit = await closed;
    await sleep(20);
    assert.deepEqual(fake.signals, ['SIGTERM', 'SIGKILL']);
    assert.equal(exits.length, 1);
    assert.equal(exits[0], exit);
    assert.match(exit.error?.message ?? '', /\b64 bytes\b/);
  });

  it('aborts an open dialog without answering it', async () => {
    const { stdout, write } = emitterStdout();
    const fake = fakeChild(stdout);
    let dialogSignal: AbortSignal | undefined;
    const child = startRpcChild({
      command: 'pi',
      args: [],
      spawn: fake.spawn,
      maxLineBytes: 128,
      onUiRequest: (_request, signal) => {
        dialogSignal = signal;
        return new Promise(() => {});
      },
    });
    write(`${JSON.stringify({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'ok?' })}\n`);
    await waitFor(() => dialogSignal !== undefined, 'the dialog', { intervalMs: 1 });
    write(oversized(128));
    assert.equal(dialogSignal!.aborted, true);
    assert.deepEqual(fake.signals, ['SIGTERM']);
    fake.exit('SIGTERM');
    await child.exited;
    assert.equal(fake.stdinText.join('').includes('extension_ui_response'), false, 'the aborted dialog is not answered');
  });
});
