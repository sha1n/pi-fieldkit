import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SIGTERM_GRACE_MS,
  DEFAULT_STDIN_CLOSE_GRACE_MS,
  STDERR_TAIL_BYTES,
  startRpcChild,
  type ChildExit,
  type RpcChild,
  type RpcChildOptions,
  type RpcEvent,
  type UiDialogRequest,
  type UiDialogResult,
} from '../../extensions/subagents/rpc-child.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const started: RpcChild[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of started) {
    if (child.pid !== undefined && isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function recordFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-child-test-'));
  tempDirs.push(dir);
  return join(dir, 'record.jsonl');
}

function readRecord(file: string): Array<{ argv?: string[]; received?: Record<string, unknown> }> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
}

interface StubOptions extends Partial<RpcChildOptions> {
  stubOptions?: Record<string, unknown>;
}

function startStub(scenario: string, options: StubOptions = {}): { child: RpcChild; events: RpcEvent[] } {
  const events: RpcEvent[] = [];
  const { stubOptions, ...rest } = options;
  const child = startRpcChild({
    command: process.execPath,
    args: [STUB, '--scenario', scenario],
    cwd: import.meta.dirname,
    env: { ...process.env, STUB_OPTIONS: JSON.stringify(stubOptions ?? {}) },
    onEvent: (event) => events.push(event),
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    ...rest,
  });
  started.push(child);
  return { child, events };
}

async function waitForEvent(events: RpcEvent[], type: string): Promise<RpcEvent> {
  let found: RpcEvent | undefined;
  await waitFor(() => {
    found = events.find((event) => event.type === type);
    return found !== undefined;
  }, `a ${type} event`);
  return found as RpcEvent;
}

function messageTexts(events: RpcEvent[]): string[] {
  return events
    .filter((event) => event.type === 'message_end')
    .map((event) => {
      const { message } = event;
      assert.ok(typeof message === 'object' && message !== null && 'content' in message, 'message_end carries a message');
      const { content } = message;
      if (!Array.isArray(content)) return String(content);
      return content
        .filter((part: { type: string }) => part.type === 'text')
        .map((part: { text: string }) => part.text)
        .join('');
    });
}

describe('defaults', () => {
  it('uses the timeouts and bounds from the design', () => {
    assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 30_000);
    assert.equal(DEFAULT_STDIN_CLOSE_GRACE_MS, 3_000);
    assert.equal(DEFAULT_SIGTERM_GRACE_MS, 5_000);
    assert.equal(STDERR_TAIL_BYTES, 64 * 1024);
  });
});

describe('spawn', () => {
  it('spawns through the injected function with three pipes, the given cwd, and env', async () => {
    const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const spawn = asSpawn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      return nodeSpawn(command, args, options);
    });
    const env = { ...process.env, STUB_OPTIONS: '{}', EXTRA_VAR: 'x' };
    const { child } = startStub('normal', { spawn, env });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, process.execPath);
    assert.deepEqual(calls[0].args, [STUB, '--scenario', 'normal']);
    assert.equal(calls[0].options.cwd, import.meta.dirname);
    assert.equal((calls[0].options.env as Record<string, string>).EXTRA_VAR, 'x');
    assert.deepEqual(calls[0].options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.notEqual(calls[0].options.shell, true);
    assert.equal(typeof child.pid, 'number');
    await child.close();
  });

  it('reports a missing executable as an exit with the spawn error instead of throwing', async () => {
    const exits: ChildExit[] = [];
    const child = startRpcChild({
      command: join(tmpdir(), 'no-such-executable-for-rpc-child-test'),
      args: [],
      onExit: (exit) => exits.push(exit),
    });
    started.push(child);
    const exit = await child.exited;
    assert.ok(exit.error instanceof Error);
    assert.match(exit.error.message, /ENOENT/);
    assert.equal(exit.code, null);
    await assert.rejects(child.request({ type: 'get_state' }));
    await child.close();
    assert.equal(exits.length, 1);
  });

  it('reports a synchronous spawn failure as an exit instead of throwing', async () => {
    const exits: ChildExit[] = [];
    const spawn = asSpawn(() => {
      throw new Error('spawn blew up');
    });
    const child = startRpcChild({ command: 'pi', args: [], spawn, onExit: (exit) => exits.push(exit) });
    const exit = await child.exited;
    assert.equal(exit.error?.message, 'spawn blew up');
    assert.equal(child.pid, undefined);
    await assert.rejects(child.request({ type: 'prompt', message: 'x' }));
    assert.equal(exits.length, 1);
  });
});

describe('requests', () => {
  it('resolves a request with the response record whose id matches', async () => {
    const { child } = startStub('normal');
    const response = await child.request({ type: 'stub_echo', payload: { n: 1 } });
    assert.equal(response.type, 'response');
    assert.equal(response.success, true);
    assert.equal(response.command, 'stub_echo');
    assert.deepEqual(response.data, { n: 1 });
    await child.close();
  });

  it('correlates responses by id, not by order', async () => {
    const { child } = startStub('normal');
    const order: string[] = [];
    const slow = child.request({ type: 'stub_echo', payload: 'slow', stubDelayMs: 150 }).then((r) => {
      order.push(r.data as string);
      return r;
    });
    const fast = child.request({ type: 'stub_echo', payload: 'fast' }).then((r) => {
      order.push(r.data as string);
      return r;
    });
    const [slowResponse, fastResponse] = await Promise.all([slow, fast]);
    assert.equal(slowResponse.data, 'slow');
    assert.equal(fastResponse.data, 'fast');
    assert.deepEqual(order, ['fast', 'slow']);
    await child.close();
  });

  it('assigns a distinct id to each request it sends', async () => {
    const file = recordFile();
    const { child } = startStub('normal', { stubOptions: { recordFile: file } });
    await Promise.all([child.request({ type: 'get_state' }), child.request({ type: 'get_state' })]);
    await child.close();
    const ids = readRecord(file)
      .filter((entry) => entry.received)
      .map((entry) => entry.received!.id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2);
    for (const id of ids) assert.ok(id !== undefined && id !== null);
  });

  it('rejects a request whose response reports failure, with the error text', async () => {
    const { child } = startStub('normal');
    await assert.rejects(child.request({ type: 'no_such_command' }), /Unknown command: no_such_command/);
    await child.close();
  });

  it('rejects a request with no response after the request timeout', async () => {
    const { child } = startStub('no-response', { requestTimeoutMs: 100 });
    const startedAt = Date.now();
    await assert.rejects(child.request({ type: 'get_state' }), /tim(e|ed) ?out/i);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 90, `rejected after ${elapsed} ms`);
    assert.ok(elapsed < 1000, `rejected after ${elapsed} ms`);
    await child.close();
  });

  it('lets a single request override the timeout', async () => {
    const { child } = startStub('normal', { requestTimeoutMs: 5_000, stubOptions: { responseDelayMs: 500 } });
    const startedAt = Date.now();
    await assert.rejects(child.request({ type: 'get_state' }, { timeoutMs: 50 }), /tim(e|ed) ?out/i);
    assert.ok(Date.now() - startedAt < 400);
    await child.close();
  });

  it('resolves a slow response that arrives within the timeout', async () => {
    const { child } = startStub('normal', { requestTimeoutMs: 1_000, stubOptions: { responseDelayMs: 100 } });
    const response = await child.request({ type: 'get_state' });
    assert.equal(response.success, true);
    await child.close();
  });

  it('rejects pending requests when the child exits', async () => {
    const { child } = startStub('exit-on-prompt', { requestTimeoutMs: 5_000 });
    const startedAt = Date.now();
    await assert.rejects(child.request({ type: 'prompt', message: 'go' }));
    assert.ok(Date.now() - startedAt < 2_000);
    const exit = await child.exited;
    assert.equal(exit.code, 2);
  });

  it('rejects a request made after the child exited', async () => {
    const { child } = startStub('early-exit');
    await child.exited;
    await assert.rejects(child.request({ type: 'get_state' }));
  });

  it('acknowledges steer', async () => {
    const file = recordFile();
    const { child } = startStub('hang', { stubOptions: { recordFile: file } });
    await child.request({ type: 'prompt', message: 'go' });
    const response = await child.request({ type: 'steer', message: 'change course' });
    assert.equal(response.success, true);
    await child.close();
    const steer = readRecord(file).find((entry) => entry.received?.type === 'steer');
    assert.equal(steer?.received?.message, 'change course');
  });
});

describe('events', () => {
  it('delivers events to the listener in order, without responses', async () => {
    const { child, events } = startStub('normal');
    const response = await child.request({ type: 'prompt', message: 'do it' });
    assert.deepEqual(response.data, { disposition: 'started' });
    await waitForEvent(events, 'agent_settled');
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'agent_start',
        'turn_start',
        'message_start',
        'message_end',
        'message_start',
        'message_update',
        'message_end',
        'tool_execution_start',
        'tool_execution_update',
        'tool_execution_end',
        'turn_end',
        'turn_start',
        'message_start',
        'message_update',
        'message_end',
        'turn_end',
        'agent_end',
        'agent_settled',
      ],
    );
    assert.deepEqual(events.at(-1), { type: 'agent_settled', aborted: false });
    assert.equal(child.ignoredLines, 0);
    await child.close();
  });

  it('ignores and counts unparsable lines, untyped records, and unmatched responses', async () => {
    const { child, events } = startStub('garbage');
    await child.request({ type: 'prompt', message: 'go' });
    await waitForEvent(events, 'agent_settled');
    // not json, [1,2,3], 42, {"noType":true}, response with unknown id, response without id, truncated object
    assert.equal(child.ignoredLines, 7);
    assert.ok(events.every((event) => event.type !== 'response'));
    assert.equal(events.at(-1)?.type, 'agent_settled');
    await child.close();
  });

  it('delivers every event written before the exit before reporting the exit', async () => {
    const { child, events } = startStub('exit-mid-run', { stubOptions: { exitCode: 3 } });
    await child.request({ type: 'prompt', message: 'go' });
    const exit = await child.exited;
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 3, signal: null });
    assert.equal(events.at(-1)?.type, 'message_update');
    assert.equal(events.length, 6);
  });
});

describe('extension UI requests', () => {
  for (const [method, result] of [
    ['select', { value: 'Allow' }],
    ['confirm', { confirmed: true }],
    ['input', { value: 'typed' }],
    ['editor', { value: 'edited\ntext' }],
  ] as Array<[string, UiDialogResult]>) {
    it(`passes ${method} to the handler and answers with its result`, async () => {
      const requests: UiDialogRequest[] = [];
      const { child, events } = startStub('dialog', {
        stubOptions: { dialogs: [method] },
        onUiRequest: async (request) => {
          requests.push(request);
          return result;
        },
      });
      await child.request({ type: 'prompt', message: 'go' });
      await waitForEvent(events, 'agent_settled');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, method);
      assert.equal(requests[0].id, 'ui-1');
      assert.equal(typeof requests[0].title, 'string');
      const answer = JSON.parse(messageTexts(events)[1]);
      assert.deepEqual(answer, { type: 'extension_ui_response', id: 'ui-1', ...result });
      assert.ok(events.every((event) => event.type !== 'extension_ui_request'));
      await child.close();
    });
  }

  it('answers dialogs with cancelled when there is no handler', async () => {
    const { child, events } = startStub('dialog', { stubOptions: { dialogs: ['select', 'confirm'] } });
    await child.request({ type: 'prompt', message: 'go' });
    await waitForEvent(events, 'agent_settled');
    const answers = messageTexts(events)
      .slice(1, 3)
      .map((text) => JSON.parse(text));
    assert.deepEqual(answers, [
      { type: 'extension_ui_response', id: 'ui-1', cancelled: true },
      { type: 'extension_ui_response', id: 'ui-2', cancelled: true },
    ]);
    await child.close();
  });

  it('answers cancelled when the handler fails', async () => {
    const { child, events } = startStub('dialog', {
      stubOptions: { dialogs: ['input'] },
      onUiRequest: async () => {
        throw new Error('no UI');
      },
    });
    await child.request({ type: 'prompt', message: 'go' });
    await waitForEvent(events, 'agent_settled');
    assert.deepEqual(JSON.parse(messageTexts(events)[1]), {
      type: 'extension_ui_response',
      id: 'ui-1',
      cancelled: true,
    });
    await child.close();
  });

  it('answers a pending dialog with cancelled and aborts the handler signal when closing', async () => {
    const file = recordFile();
    let handlerSignal: AbortSignal | undefined;
    let handlerCalled!: () => void;
    const called = new Promise<void>((resolve) => (handlerCalled = resolve));
    const { child } = startStub('dialog', {
      stubOptions: { dialogs: ['confirm'], recordFile: file },
      onUiRequest: (_request, signal) => {
        handlerSignal = signal;
        handlerCalled();
        return new Promise<UiDialogResult>(() => {});
      },
    });
    await child.request({ type: 'prompt', message: 'go' });
    await called;
    const exit = await child.close();
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
    assert.equal(handlerSignal?.aborted, true);
    const responses = readRecord(file).filter((entry) => entry.received?.type === 'extension_ui_response');
    assert.deepEqual(
      responses.map((entry) => entry.received),
      [{ type: 'extension_ui_response', id: 'ui-1', cancelled: true }],
    );
  });

  it('ignores fire-and-forget methods: no handler call, no response, no event', async () => {
    const file = recordFile();
    const requests: UiDialogRequest[] = [];
    const { child, events } = startStub('fire-and-forget', {
      stubOptions: { recordFile: file },
      onUiRequest: async (request) => {
        requests.push(request);
        return { cancelled: true };
      },
    });
    await child.request({ type: 'prompt', message: 'go' });
    await waitForEvent(events, 'agent_settled');
    await child.close();
    assert.equal(requests.length, 0);
    assert.ok(events.every((event) => event.type !== 'extension_ui_request'));
    const received = readRecord(file)
      .filter((entry) => entry.received)
      .map((entry) => entry.received!.type);
    assert.deepEqual(received, ['prompt']);
  });
});

describe('stderr', () => {
  it('keeps a bounded 64 KB tail and never writes to the parent stderr', async () => {
    const writes: unknown[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      writes.push(chunk);
      return (originalWrite as (...args: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      const { child } = startStub('stderr-flood', { stubOptions: { stderrBytes: 200_000 } });
      await child.request({ type: 'get_state' });
      await child.close();
      const tail = child.stderrTail;
      assert.ok(Buffer.byteLength(tail) <= STDERR_TAIL_BYTES, `tail is ${Buffer.byteLength(tail)} bytes`);
      assert.ok(Buffer.byteLength(tail) >= STDERR_TAIL_BYTES - 1024, `tail is ${Buffer.byteLength(tail)} bytes`);
      assert.ok(tail.endsWith('STDERR-END\n'));
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.deepEqual(writes, []);
  });

  it('keeps the stderr of a child that exits at startup', async () => {
    const { child } = startStub('early-exit', { stubOptions: { stderr: 'Error: model not found', exitCode: 1 } });
    const exit = await child.exited;
    assert.equal(exit.code, 1);
    assert.match(child.stderrTail, /Error: model not found/);
  });
});

describe('exit', () => {
  it('reports an exit code once', async () => {
    const exits: ChildExit[] = [];
    const { child } = startStub('early-exit', { stubOptions: { exitCode: 4 }, onExit: (exit) => exits.push(exit) });
    const exit = await child.exited;
    await child.close();
    await child.close();
    assert.equal(exits.length, 1);
    assert.equal(exits[0], exit);
    assert.equal(exit.code, 4);
    assert.equal(exit.signal, null);
    assert.equal(exit.error, undefined);
  });

  it('reports a terminating signal', async () => {
    const exits: ChildExit[] = [];
    const { child } = startStub('exit-mid-run', {
      stubOptions: { signal: 'SIGKILL' },
      onExit: (exit) => exits.push(exit),
    });
    await child.request({ type: 'prompt', message: 'go' });
    const exit = await child.exited;
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: null, signal: 'SIGKILL' });
    assert.equal(exits.length, 1);
    assert.equal(isAlive(child.pid!), false);
  });
});

describe('close', () => {
  it('closes stdin and resolves with the exit of a child that exits on its own', async () => {
    const { child } = startStub('normal', { stdinCloseGraceMs: 2_000, sigtermGraceMs: 2_000 });
    await child.request({ type: 'get_state' });
    const startedAt = Date.now();
    const exit = await child.close();
    assert.ok(Date.now() - startedAt < 1_500);
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
    assert.equal(isAlive(child.pid!), false);
  });

  it('sends SIGTERM after the stdin grace period when the child ignores stdin close', async () => {
    const { child } = startStub('ignore-stdin-close', { stdinCloseGraceMs: 100, sigtermGraceMs: 2_000 });
    await child.request({ type: 'get_state' });
    const startedAt = Date.now();
    const exit = await child.close();
    const elapsed = Date.now() - startedAt;
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: null, signal: 'SIGTERM' });
    assert.ok(elapsed >= 95, `exited after ${elapsed} ms`);
    assert.ok(elapsed < 1_500, `exited after ${elapsed} ms`);
    assert.equal(isAlive(child.pid!), false);
  });

  it('sends SIGKILL after the SIGTERM grace period when the child ignores SIGTERM', async () => {
    const { child } = startStub('ignore-sigterm', { stdinCloseGraceMs: 100, sigtermGraceMs: 150 });
    await child.request({ type: 'get_state' });
    const startedAt = Date.now();
    const exit = await child.close();
    const elapsed = Date.now() - startedAt;
    assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: null, signal: 'SIGKILL' });
    assert.ok(elapsed >= 245, `exited after ${elapsed} ms`);
    assert.ok(elapsed < 2_000, `exited after ${elapsed} ms`);
    assert.match(child.stderrTail, /stub: SIGTERM ignored/);
    assert.equal(isAlive(child.pid!), false);
  });

  it('is idempotent: concurrent and repeated calls resolve with the same exit, reported once', async () => {
    const exits: ChildExit[] = [];
    const { child } = startStub('ignore-stdin-close', {
      stdinCloseGraceMs: 50,
      sigtermGraceMs: 500,
      onExit: (exit) => exits.push(exit),
    });
    await child.request({ type: 'get_state' });
    const [first, second] = await Promise.all([child.close(), child.close()]);
    const third = await child.close();
    assert.equal(first, second);
    assert.equal(first, third);
    assert.equal(first.signal, 'SIGTERM');
    assert.equal(exits.length, 1);
    assert.equal(isAlive(child.pid!), false);
  });

  it('rejects pending requests when closing', async () => {
    const { child } = startStub('no-response', { requestTimeoutMs: 5_000 });
    const pending = child.request({ type: 'get_state' });
    const closed = child.close();
    await assert.rejects(pending);
    await closed;
  });

  it('settles after SIGKILL even when a grandchild still holds the inherited stdout and stderr', async (t) => {
    const grandchildScript = 'setInterval(() => {}, 1e9)';
    const parentScript = `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: ['ignore', 'inherit', 'inherit'] });
      process.on('SIGTERM', () => {});
      process.stdout.write(JSON.stringify({ type: 'grandchild', pid: grandchild.pid }) + '\\n');
      setInterval(() => {}, 1e9);
    `;
    const events: RpcEvent[] = [];
    const child = startRpcChild({
      command: process.execPath,
      args: ['-e', parentScript],
      onEvent: (event) => events.push(event),
      stdinCloseGraceMs: 50,
      sigtermGraceMs: 50,
    });
    started.push(child);
    const grandchildPid = (await waitForEvent(events, 'grandchild')).pid as number;
    t.after(() => {
      if (isAlive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL');
    });

    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      child.close().then((exit) => ({ exit })),
      new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), 2_000))),
    ]);
    clearTimeout(timer);
    assert.notEqual(outcome, 'timeout', 'close() did not settle within 2 s of SIGKILL escalation');
    assert.equal((outcome as { exit: ChildExit }).exit.signal, 'SIGKILL');
    assert.equal(isAlive(child.pid!), false);
  });

  it('delivers an unterminated final record before onExit when a grandchild keeps stdout open past exit', async (t) => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { stdio: ['ignore', 'inherit', 'inherit'] });
      process.stdout.write(JSON.stringify({ type: 'grandchild', pid: grandchild.pid }) + '\\n');
      process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'final' }), () => process.exit(0)));
      process.stdin.resume();
    `;
    const order: string[] = [];
    const events: RpcEvent[] = [];
    const child = startRpcChild({
      command: process.execPath,
      args: ['-e', parentScript],
      onEvent: (event) => {
        events.push(event);
        order.push(event.type);
      },
      onExit: () => order.push('exit'),
    });
    started.push(child);
    const grandchildPid = (await waitForEvent(events, 'grandchild')).pid as number;
    t.after(() => {
      if (isAlive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL');
    });

    const exit = await child.close();
    assert.equal(exit.code, 0);
    assert.deepEqual(order, ['grandchild', 'final', 'exit']);
  });

  it('leaves no process behind for a running child that ignores abort', async () => {
    const { child, events } = startStub('ignore-abort', { stubOptions: { ignoreStdinClose: true } });
    await child.request({ type: 'prompt', message: 'go' });
    assert.equal((await child.request({ type: 'abort' })).success, true);
    await sleep(50);
    assert.ok(events.every((event) => event.type !== 'agent_settled'));
    const exit = await child.close();
    assert.equal(exit.signal, 'SIGTERM');
    assert.equal(isAlive(child.pid!), false);
  });
});
