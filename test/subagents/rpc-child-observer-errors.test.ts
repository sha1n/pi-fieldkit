import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { startRpcChild, type RpcChild, type RpcChildOptions, type RpcEvent } from '../../extensions/subagents/rpc-child.ts';
import { waitFor } from '../helpers/wait.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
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

function startStub(scenario: string, options: Partial<RpcChildOptions> = {}): RpcChild {
  const child = startRpcChild({
    command: process.execPath,
    args: [STUB, '--scenario', scenario],
    cwd: import.meta.dirname,
    env: { ...process.env, STUB_OPTIONS: '{}' },
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    requestTimeoutMs: 2_000,
    ...options,
  });
  started.push(child);
  return child;
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe('observer exceptions stay inside the child wrapper', () => {
  it('an onEvent that throws on every event still receives every later event and responses still resolve', async () => {
    const seen: RpcEvent[] = [];
    const child = startStub('normal', {
      onEvent: (event) => {
        seen.push(event);
        throw new Error('observer failure');
      },
    });
    await within(child.request({ type: 'prompt', message: 'go' }), 2_000, 'prompt');
    await waitFor(() => seen.some((event) => event.type === 'agent_settled'), 'agent_settled');
    const echoed = await within(child.request({ type: 'stub_echo', payload: 'still alive' }), 2_000, 'stub_echo');
    assert.equal(echoed.data, 'still alive');
    await within(child.close(), 3_000, 'close');
  });

  it('an onExit that throws still resolves exited and close()', async () => {
    let exits = 0;
    const child = startStub('normal', {
      onExit: () => {
        exits++;
        throw new Error('observer failure on exit');
      },
    });
    await within(child.request({ type: 'get_state' }), 2_000, 'get_state');
    const exit = await within(child.close(), 3_000, 'close');
    assert.equal(exit.code, 0);
    await within(child.exited, 1_000, 'exited');
    // Give a stray throw from the close handler a chance to surface before the test ends.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(exits, 1);
  });

  it('an onExit that throws after a spawn failure still resolves exited and rejects requests', async () => {
    let exits = 0;
    const uncaught: unknown[] = [];
    // A throw from a queued microtask is otherwise reported only after the test ends.
    process.setUncaughtExceptionCaptureCallback((error) => uncaught.push(error));
    const child = startRpcChild({
      command: process.execPath,
      args: [],
      spawn: () => {
        throw new Error('spawn refused');
      },
      onExit: () => {
        exits++;
        throw new Error('observer failure on exit');
      },
    });
    const exit = await within(child.exited, 1_000, 'exited');
    assert.match(exit.error?.message ?? '', /spawn refused/);
    await assert.rejects(child.request({ type: 'get_state' }), /exited/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.setUncaughtExceptionCaptureCallback(null);
    assert.deepEqual(uncaught.map(String), []);
    assert.equal(exits, 1);
  });
});
