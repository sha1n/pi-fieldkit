import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createRun, type ChildLaunch, type LaunchInput, type Run, type RunOptions } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';
import { waitFor } from '../helpers/wait.ts';

const CHILD = join(import.meta.dirname, 'fixtures', 'scripted-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of spawned) {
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

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'run-settlement-test-')));
  tempDirs.push(dir);
  return dir;
}

function trackingSpawn(pids: number[], onSpawn?: () => void): RunOptions['spawn'] {
  return asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    onSpawn?.();
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  });
}

interface Harness {
  run: Run;
  launches: LaunchInput[];
  pids: number[];
}

interface HarnessOptions extends Partial<RunOptions> {
  childOptions?: Record<string, unknown>;
  /** Runs after the harness recorded the launch input; may replace or break the system prompt file. */
  onLaunch?: (input: LaunchInput) => void;
  /** Runs before each child is spawned, once the system prompt file is written. */
  onSpawn?: () => void;
}

function harness(options: HarnessOptions = {}): Harness {
  const { childOptions = {}, onLaunch, onSpawn, ...rest } = options;
  const launches: LaunchInput[] = [];
  const pids: number[] = [];
  const spawn = trackingSpawn(pids, onSpawn);
  const buildLaunch = (input: LaunchInput): ChildLaunch => {
    launches.push(input);
    onLaunch?.(input);
    return {
      command: process.execPath,
      args: [CHILD],
      cwd: import.meta.dirname,
      env: { ...process.env, STUB_OPTIONS: JSON.stringify(childOptions) },
    };
  };
  const run = createRun({
    agentId: 'r1v1e1',
    type: 'general-purpose',
    description: 'review run',
    prompt: 'do the task',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: tempDir(),
    sessionDir: realpathSync(tmpdir()),
    buildLaunch,
    spawn,
    requestTimeoutMs: 2_000,
    abortGraceMs: 1_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
    ...rest,
  });
  return { run, launches, pids };
}

/** Rejects when the promise does not settle in time, so a stranded run fails the test instead of hanging it. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function assertNoProcess(h: Harness): Promise<void> {
  await within(h.run.whenClosed(), 3_000, 'whenClosed');
  for (const pid of h.pids) assert.equal(isAlive(pid), false, `pid ${pid} is still alive`);
}

describe('a prompt handled without a run settles the attempt', () => {
  it('a prompt response with disposition "handled" completes the run with no further events', async () => {
    const h = harness({ childOptions: { disposition: 'handled' } });
    h.run.start();
    const state = await within(h.run.whenTerminal(), 1_500, 'the handled attempt');
    assert.equal(state, 'completed');
    await assertNoProcess(h);
  });

  it('a resume whose prompt is handled settles instead of waiting for agent_settled', async () => {
    const sessionFile = existingFile(join(tempDir(), 'child-session.jsonl'));
    let disposition = 'started';
    const launches: LaunchInput[] = [];
    const run = createRun({
      agentId: 'r1v1e2',
      type: 'general-purpose',
      description: 'review run',
      prompt: 'do the task',
      systemPrompt: 'x',
      systemPromptDir: tempDir(),
      sessionDir: realpathSync(tmpdir()),
      spawn: trackingSpawn([]),
      requestTimeoutMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
      buildLaunch: (input) => {
        launches.push(input);
        const launch = {
          command: process.execPath,
          args: [CHILD],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile, disposition }) },
        };
        disposition = 'handled';
        return launch;
      },
    });
    run.start();
    assert.equal(await within(run.whenTerminal(), 2_000, 'the first attempt'), 'completed');
    await within(run.sendMessage('/handled-command'), 2_000, 'the resume');
    assert.equal(launches.length, 2);
    assert.equal(await within(run.whenTerminal(), 1_500, 'the handled resume'), 'completed');
    await within(run.whenClosed(), 3_000, 'whenClosed');
  });
});

describe('every non-abort request timeout fails the attempt', () => {
  it('a steer with no response fails the run and closes its child', async () => {
    const h = harness({ requestTimeoutMs: 300, childOptions: { afterPrompt: 'hang', noResponse: ['steer'] } });
    h.run.start();
    await waitFor(() => h.run.state === 'running', 'running');
    await assert.rejects(within(h.run.sendMessage('change course'), 2_000, 'steer'), /timed out/);
    assert.equal(await within(h.run.whenTerminal(), 1_000, 'the timed-out run'), 'failed');
    assert.match(h.run.reason ?? '', /steer.*timed out/);
    await assertNoProcess(h);
  });

  it('a get_state with no response fails the run instead of being ignored', async () => {
    const h = harness({ requestTimeoutMs: 300, childOptions: { afterPrompt: 'hang', noResponse: ['get_state'] } });
    h.run.start();
    assert.equal(await within(h.run.whenTerminal(), 1_500, 'the timed-out run'), 'failed');
    assert.match(h.run.reason ?? '', /get_state.*timed out/);
    await assertNoProcess(h);
  });
});

describe('observer exceptions do not strand the run', () => {
  it('a change listener that always throws neither breaks start() nor prevents completion and close', async () => {
    const h = harness({
      onChange: () => {
        throw new Error('observer failure');
      },
    });
    assert.doesNotThrow(() => h.run.start());
    assert.equal(await within(h.run.whenTerminal(), 2_000, 'the run'), 'completed');
    await assertNoProcess(h);
  });

  it('a change listener that throws on the terminal state still resolves whenTerminal and closes the child', async () => {
    const h = harness({
      onChange: (run) => {
        if (run.state === 'completed') throw new Error('observer failure on completion');
      },
    });
    h.run.start();
    assert.equal(await within(h.run.whenTerminal(), 2_000, 'the run'), 'completed');
    await assertNoProcess(h);
  });

  it('a change listener that throws on stop still stops a running run and closes the child', async () => {
    const h = harness({
      childOptions: { afterPrompt: 'hang' },
      onChange: (run) => {
        if (run.state === 'stopped') throw new Error('observer failure on stop');
      },
    });
    h.run.start();
    await waitFor(() => h.run.state === 'running', 'running');
    assert.equal(await within(h.run.stop('user stop'), 2_000, 'stop'), 'stopped');
    await assertNoProcess(h);
  });
});

describe('termination from a subscriber or during a resume keeps every child tracked', () => {
  it('stop() from the "starting" change event launches no child', async () => {
    let stopped = false;
    const h = harness({
      onChange: (run) => {
        if (run.state === 'starting' && !stopped) {
          stopped = true;
          void run.stop('stopped while starting');
        }
      },
    });
    h.run.start();
    assert.equal(h.run.state, 'stopped');
    assert.equal(h.launches.length, 0, 'no child may be launched after the run ended');
    assert.deepEqual(h.pids, []);
    await within(h.run.whenClosed(), 1_000, 'whenClosed');
  });

  it('interrupt() from the "starting" change event launches no child', async () => {
    let interrupted = false;
    const h = harness({
      onChange: (run) => {
        if (run.state === 'starting' && !interrupted) {
          interrupted = true;
          run.interrupt('session ended');
        }
      },
    });
    h.run.start();
    assert.equal(h.run.state, 'interrupted');
    assert.equal(h.launches.length, 0, 'no child may be launched after the run ended');
    assert.deepEqual(h.pids, []);
  });

  it('a resume stopped while the prior child is still closing keeps whenClosed waiting for that child', async () => {
    const sessionFile = join(tempDir(), 'child-session.jsonl');
    const h = harness({
      childOptions: { sessionFile, ignoreStdinClose: true },
      stdinCloseGraceMs: 600,
      sigtermGraceMs: 200,
    });
    h.run.start();
    assert.equal(await within(h.run.whenTerminal(), 2_000, 'the first attempt'), 'completed');
    const [firstPid] = h.pids;
    assert.ok(firstPid !== undefined);
    assert.ok(isAlive(firstPid), 'the prior child should still be closing');

    const resumed = h.run.sendMessage('continue').catch(() => {});
    await h.run.stop('stopped during resume');
    assert.equal(h.run.state, 'stopped');

    await within(h.run.whenClosed(), 3_000, 'whenClosed');
    assert.equal(isAlive(firstPid), false, 'whenClosed resolved while the prior child was still alive');
    await resumed;
    assert.equal(h.launches.length, 1, 'the stopped resume must not launch a child');
  });
});

describe('system prompt file cleanup failure does not strand closing', () => {
  function replaceWithDirectory(input: LaunchInput): void {
    rmSync(input.systemPromptFile, { force: true });
    mkdirSync(input.systemPromptFile);
    writeFileSync(join(input.systemPromptFile, 'keep'), 'x');
  }

  it('whenClosed resolves after a child closes even when removing the file throws', async () => {
    const h: Harness = harness({ onSpawn: () => replaceWithDirectory(h.launches[0]) });
    h.run.start();
    assert.equal(await within(h.run.whenTerminal(), 2_000, 'the run'), 'completed');
    await assertNoProcess(h);
  });

  it('a launch failure with a failing cleanup fails the run without throwing from start()', async () => {
    const h = harness({
      onLaunch: (input) => {
        replaceWithDirectory(input);
        throw new Error('launch failed');
      },
    });
    assert.doesNotThrow(() => h.run.start());
    assert.equal(h.run.state, 'failed');
    assert.match(h.run.reason ?? '', /launch failed/);
    await within(h.run.whenClosed(), 1_000, 'whenClosed');
  });
});
