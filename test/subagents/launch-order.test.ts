import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs, { mkdtempSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createLaunchOrder, createRun, type LaunchOrder, type Run, type RunOptions } from '../../extensions/subagents/run.ts';
import { createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { waitFor } from '../helpers/wait.ts';

const CHILD = join(import.meta.dirname, 'fixtures', 'scripted-child.mjs');
const TURNS_CHILD = join(import.meta.dirname, 'fixtures', 'turns-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Collects unhandled rejections while `body` runs. */
async function withUnhandledRejections(body: (seen: unknown[]) => Promise<void>): Promise<void> {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => seen.push(reason);
  process.on('unhandledRejection', listener);
  try {
    await body(seen);
  } finally {
    process.off('unhandledRejection', listener);
  }
}

type OpenHook = (path: string, open: () => Promise<fs.promises.FileHandle>) => Promise<fs.promises.FileHandle>;

/** Routes `fs.promises.open` of `.md` files through `hook` while `body` runs. */
async function withOpenHook(hook: OpenHook, body: () => Promise<void>): Promise<void> {
  const promises = fs.promises as unknown as Record<string, unknown>;
  const original = fs.promises.open;
  promises.open = (...args: Parameters<typeof fs.promises.open>) => {
    const path = String(args[0]);
    const open = () => original(...args);
    return path.endsWith('.md') ? hook(path, open) : open();
  };
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    promises.open = original;
    syncBuiltinESMExports();
  }
}

/** Holds the open of each agent's prompt file until its gate is released. */
function gates(agentIds: string[]) {
  const map = new Map(agentIds.map((id) => [id, deferred()]));
  const hook: OpenHook = async (path, open) => {
    const id = [...map.keys()].find((agentId) => path.includes(`${agentId}-`));
    if (id) await map.get(id)!.promise;
    return open();
  };
  return { hook, release: (id: string) => map.get(id)!.resolve() };
}

function harness() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'launch-order-')));
  tempDirs.push(dir);
  const spawns: string[] = [];
  const launchOrder = createLaunchOrder();
  const make = (agentId: string, overrides: Partial<RunOptions> = {}): Run =>
    createRun({
      agentId,
      type: 'general-purpose',
      description: agentId,
      prompt: 'p',
      systemPrompt: 'You are a test subagent.\n',
      systemPromptDir: dir,
      sessionDir: dir,
      launchOrder,
      buildLaunch: () => ({
        command: process.execPath,
        args: [CHILD],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_OPTIONS: '{}' },
      }),
      spawn: asSpawn((command: string, args: readonly string[], options: Record<string, unknown>) => {
        spawns.push(agentId);
        const proc = nodeSpawn(command, args, options);
        spawned.push(proc);
        return proc;
      }),
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
      ...overrides,
    });
  const files = () => readdirSync(dir);
  return { dir, spawns, make, files };
}

describe('LaunchOrder', () => {
  it('runs callbacks in reservation order and handles a later rejection while an earlier slot is pending', async () => {
    await withUnhandledRejections(async (seen) => {
      const order: LaunchOrder = createLaunchOrder();
      const calls: string[] = [];
      const first = order.reserve();
      const second = order.reserve();
      second.fill(
        Promise.reject(new Error('second failed')),
        () => calls.push('second ready'),
        (error) => calls.push(`second error: ${(error as Error).message}`),
      );
      await flush();
      // A length check: deepEqual(calls, []) would narrow the const `calls` to never[] for the rest of the test.
      assert.equal(calls.length, 0);
      const firstWrite = deferred();
      first.fill(
        firstWrite.promise,
        () => calls.push('first ready'),
        () => calls.push('first error'),
      );
      await flush();
      assert.deepEqual(calls, []);
      firstWrite.resolve();
      await flush();
      assert.deepEqual(calls, ['first ready', 'second error: second failed']);
      assert.deepEqual(seen, []);
    });
  });

  it('lets later slots run once an earlier slot is released', async () => {
    const order = createLaunchOrder();
    const calls: string[] = [];
    const first = order.reserve();
    order.reserve().fill(
      Promise.resolve(),
      () => calls.push('second ready'),
      () => calls.push('second error'),
    );
    await flush();
    assert.deepEqual(calls, []);
    first.release();
    await flush();
    assert.deepEqual(calls, ['second ready']);
  });
});

describe('asynchronous prompt-file writes', () => {
  it('spawn children in start order when a later write finishes first', async () => {
    const h = harness();
    const gate = gates(['aaaaa1']);
    await withOpenHook(gate.hook, async () => {
      const first = h.make('aaaaa1');
      const second = h.make('bbbbb2');
      first.start();
      second.start();
      await flush();
      assert.deepEqual(h.spawns, []);
      gate.release('aaaaa1');
      await waitFor(() => h.spawns.length === 2, 'both children to spawn');
      assert.deepEqual(h.spawns, ['aaaaa1', 'bbbbb2']);
      assert.equal(await first.whenTerminal(), 'completed');
      assert.equal(await second.whenTerminal(), 'completed');
      await Promise.all([first.whenClosed(), second.whenClosed()]);
    });
    assert.deepEqual(h.files(), []);
  });

  it('fail a later run whose write fails while an earlier write is pending, in order and without an unhandled rejection', async () => {
    const h = harness();
    const gate = gates(['ccccc1']);
    const hook: OpenHook = (path, open) => (path.includes('ddddd2-') ? Promise.reject(new Error('open failed')) : gate.hook(path, open));
    await withUnhandledRejections(async (seen) => {
      await withOpenHook(hook, async () => {
        const first = h.make('ccccc1');
        const second = h.make('ddddd2');
        first.start();
        second.start();
        await flush();
        assert.equal(second.state, 'starting', 'the failure is reported in launch order');
        gate.release('ccccc1');
        assert.equal(await second.whenTerminal(), 'failed');
        assert.match(second.reason ?? '', /open failed/);
        assert.equal(await first.whenTerminal(), 'completed');
        await Promise.all([first.whenClosed(), second.whenClosed()]);
      });
      assert.deepEqual(seen, []);
    });
    assert.deepEqual(h.spawns, ['ccccc1']);
    assert.deepEqual(h.files(), []);
  });

  it('leave no file behind when the write fails after the file was created', async () => {
    const h = harness();
    const hook: OpenHook = async (_path, open) => {
      const handle = await open();
      const write = handle.writeFile.bind(handle);
      handle.writeFile = (async () => {
        await write('partial');
        throw new Error('disk full');
      }) as typeof handle.writeFile;
      return handle;
    };
    await withOpenHook(hook, async () => {
      const run = h.make('eeeee1');
      run.start();
      assert.equal(await run.whenTerminal(), 'failed');
      assert.match(run.reason ?? '', /disk full/);
      await run.whenClosed();
    });
    assert.deepEqual(h.spawns, []);
    assert.deepEqual(h.files(), []);
  });

  it('spawn nothing and remove the file when the run is stopped before its write finishes', async () => {
    const h = harness();
    const gate = gates(['fffff1']);
    await withOpenHook(gate.hook, async () => {
      const run = h.make('fffff1');
      run.start();
      assert.equal(await run.stop('stopped early'), 'stopped');
      let closed = false;
      void run.whenClosed().then(() => (closed = true));
      await flush();
      assert.equal(closed, false, 'whenClosed waits for the pending write');
      gate.release('fffff1');
      await run.whenClosed();
    });
    await flush();
    assert.deepEqual(h.spawns, []);
    assert.deepEqual(h.files(), []);
  });
});

/** Holds the removal of each agent's prompt files until its gate is released. */
async function withRmGates(agentIds: string[], body: (release: (id: string) => void) => Promise<void>): Promise<void> {
  const map = new Map(agentIds.map((id) => [id, deferred()]));
  const promises = fs.promises as unknown as Record<string, unknown>;
  const original = fs.promises.rm;
  promises.rm = async (...args: Parameters<typeof fs.promises.rm>) => {
    const path = String(args[0]);
    const id = [...map.keys()].find((agentId) => path.includes(`${agentId}-`));
    if (id) await map.get(id)!.promise;
    return original(...args);
  };
  syncBuiltinESMExports();
  try {
    await body((id) => map.get(id)!.resolve());
  } finally {
    promises.rm = original;
    syncBuiltinESMExports();
  }
}

const resumable = (sessionFile: string): Partial<RunOptions> => ({
  buildLaunch: () => ({
    command: process.execPath,
    args: [CHILD],
    cwd: import.meta.dirname,
    env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile }) },
  }),
});

describe('launch slots of ended attempts', () => {
  it("let a later live run spawn while a stopped run's write is still held", async () => {
    const h = harness();
    const gate = gates(['ggggg1']);
    await withOpenHook(gate.hook, async () => {
      const stopped = h.make('ggggg1');
      const live = h.make('hhhhh2');
      stopped.start();
      live.start();
      await flush();
      assert.deepEqual(h.spawns, []);
      assert.equal(await stopped.stop('stopped early'), 'stopped');
      await waitFor(() => h.spawns.length === 1, 'the live run to spawn while the stopped write is held');
      assert.deepEqual(h.spawns, ['hhhhh2']);
      assert.equal(await live.whenTerminal(), 'completed');
      gate.release('ggggg1');
      await Promise.all([stopped.whenClosed(), live.whenClosed()]);
    });
    assert.deepEqual(h.spawns, ['hhhhh2']);
    assert.deepEqual(h.files(), []);
  });

  it('keep a live resume ahead of a later start while its earlier attempt is still closing', async () => {
    const h = harness();
    await withRmGates(['iiiii1'], async (release) => {
      const resumed = h.make('iiiii1', resumable(existingFile(join(h.dir, 'iiiii1.jsonl'))));
      resumed.start();
      assert.equal(await resumed.whenTerminal(), 'completed');
      const sending = resumed.sendMessage('again');
      const later = h.make('jjjjj2');
      later.start();
      await flush();
      assert.deepEqual(h.spawns, ['iiiii1'], 'the later start waits behind the resume');
      release('iiiii1');
      await sending;
      await waitFor(() => h.spawns.length === 3, 'the resume and the later start to spawn');
      assert.deepEqual(h.spawns, ['iiiii1', 'iiiii1', 'jjjjj2']);
      assert.equal(await resumed.whenTerminal(), 'completed');
      assert.equal(await later.whenTerminal(), 'completed');
      await Promise.all([resumed.whenClosed(), later.whenClosed()]);
    });
    assert.deepEqual(
      h.files().filter((name) => name.endsWith('.md')),
      [],
    );
  });

  it('let a later start spawn once a resume waiting on its earlier cleanup is stopped', async () => {
    const h = harness();
    await withRmGates(['kkkkk1'], async (release) => {
      const resumed = h.make('kkkkk1', resumable(join(h.dir, 'kkkkk1.jsonl')));
      resumed.start();
      assert.equal(await resumed.whenTerminal(), 'completed');
      const sending = resumed.sendMessage('again').catch((error: Error) => error.message);
      const later = h.make('lllll2');
      later.start();
      await flush();
      assert.deepEqual(h.spawns, ['kkkkk1']);
      assert.equal(await resumed.stop('stopped resume'), 'stopped');
      await waitFor(() => h.spawns.length === 2, 'the later start to spawn while the earlier cleanup is held');
      assert.deepEqual(h.spawns, ['kkkkk1', 'lllll2']);
      assert.equal(await later.whenTerminal(), 'completed');
      release('kkkkk1');
      assert.match(String(await sending), /did not resume/);
      await Promise.all([resumed.whenClosed(), later.whenClosed()]);
    });
    assert.deepEqual(h.spawns, ['kkkkk1', 'lllll2']);
    assert.deepEqual(
      h.files().filter((name) => name.endsWith('.md')),
      [],
    );
  });
});

describe('the turn cap of each attempt', () => {
  function registryHarness() {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'launch-order-turns-')));
    tempDirs.push(dir);
    const definition = { maxTurns: undefined as number | undefined };
    const registry: Registry = createRegistry({
      maxConcurrent: 4,
      resolveChild: ({ agentId }) => ({
        systemPrompt: 'You are a test subagent.\n',
        buildLaunch: () => ({
          command: process.execPath,
          args: [TURNS_CHILD],
          cwd: import.meta.dirname,
          env: {
            ...process.env,
            STUB_OPTIONS: JSON.stringify({ sessionFile: existingFile(join(dir, `${agentId}.jsonl`)), turnDelayMs: 5 }),
          },
          maxTurns: definition.maxTurns,
        }),
      }),
      runDefaults: {
        spawn: asSpawn((command: string, args: readonly string[], options: Record<string, unknown>) => {
          const proc = nodeSpawn(command, args, options);
          spawned.push(proc);
          return proc;
        }),
        systemPromptDir: dir,
        sessionDir: dir,
        requestTimeoutMs: 2_000,
        abortGraceMs: 1_000,
        stdinCloseGraceMs: 200,
        sigtermGraceMs: 200,
      },
      appendEntry: () => {},
      notify: () => {},
      isCurrent: () => true,
    });
    return { registry, definition };
  }

  async function endOf(registry: Registry, agentId: string): Promise<string> {
    const outcome = await registry.wait(agentId);
    assert.equal(outcome.kind, 'terminal');
    return registry.get(agentId)?.reason ?? '';
  }

  it("uses the definition's current cap for a resume", async () => {
    const { registry, definition } = registryHarness();
    definition.maxTurns = 2;
    const { agentId } = registry.start({ type: 'turns', description: 'capped', prompt: 'p' });
    assert.match(await endOf(registry, agentId), /maxTurns \(2\)/);
    definition.maxTurns = 4;
    await registry.sendMessage(agentId, 'continue');
    assert.match(await endOf(registry, agentId), /maxTurns \(4\)/);
    await registry.shutdown();
  });

  it('keeps an explicit cap of the request across resumes', async () => {
    const { registry, definition } = registryHarness();
    definition.maxTurns = 5;
    const { agentId } = registry.start({ type: 'turns', description: 'capped', prompt: 'p', maxTurns: 2 });
    assert.match(await endOf(registry, agentId), /maxTurns \(2\)/);
    definition.maxTurns = 3;
    await registry.sendMessage(agentId, 'continue');
    assert.match(await endOf(registry, agentId), /maxTurns \(2\)/);
    await registry.shutdown();
  });
});
