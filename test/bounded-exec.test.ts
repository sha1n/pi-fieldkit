import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { execBounded, RELEASE_SCRIPT_LIMITS } from '../scripts/bounded-exec.ts';
import { waitFor } from './helpers/wait.ts';

const cwd = new URL('..', import.meta.url);
const node = (script: string) => ['-e', script];

describe('execBounded', () => {
  it("returns the command's standard output", async () => {
    assert.equal(await execBounded(process.execPath, node('process.stdout.write("out")'), cwd), 'out');
  });

  it('fails when the command fails', async () => {
    await assert.rejects(execBounded(process.execPath, node('process.exit(3)'), cwd), { status: 3 });
  });

  it('stops the command at its deadline', async () => {
    const started = Date.now();
    await assert.rejects(execBounded(process.execPath, node('setTimeout(() => {}, 10_000)'), cwd, { timeoutMs: 100, maxBytes: 1024 }), {
      code: 'ETIMEDOUT',
    });
    assert.ok(Date.now() - started < 5000);
  });

  it('kills a command that ignores SIGTERM at its deadline', async () => {
    const started = Date.now();
    await assert.rejects(
      execBounded(process.execPath, node('process.on("SIGTERM", () => {}); setTimeout(() => {}, 10_000)'), cwd, {
        timeoutMs: 300,
        maxBytes: 1024,
      }),
      { code: 'ETIMEDOUT' },
    );
    assert.ok(Date.now() - started < 300 + 1000, `returned after ${Date.now() - started} ms`);
  });

  it('stops the command once its output passes the byte cap', async () => {
    // The command outlives the kill: a SIGKILL that lands while a Node process writes its V8 coverage at
    // exit leaves an empty coverage file, which fails the coverage report of the whole suite.
    const command = node('process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 10_000);');
    await assert.rejects(execBounded(process.execPath, command, cwd, { timeoutMs: 5000, maxBytes: 1024 }), { code: 'ENOBUFS' });
  });

  describe('with descendants', () => {
    let dir: string | undefined;
    let pidFile: string | undefined;
    let caller: ChildProcess | undefined;
    /** Processes a test started and has not yet seen die; teardown kills only these. */
    const live = new Set<number>();
    /** Whether the test read the pid file; after that, `live` alone says what is still running. */
    let recorded = false;
    afterEach(() => {
      mock.restoreAll();
      // A test that failed before reading the pid file still has its processes recorded there.
      if (!recorded && pidFile !== undefined && existsSync(pidFile)) for (const pid of parsePids(pidFile)) live.add(pid);
      for (const pid of live) killQuietly(pid);
      live.clear();
      recorded = false;
      caller?.kill('SIGKILL');
      caller = undefined;
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      dir = pidFile = undefined;
    });

    /**
     * Arguments for a command that starts a descendant ignoring SIGTERM, records "<command pid> <descendant pid>" in
     * a file, then runs `then`. `descendant` is the descendant's spawn options.
     */
    const commandWithDescendant = (then: string, descendant = "{ stdio: 'inherit' }") => {
      dir = mkdtempSync(join(tmpdir(), 'bounded-exec-'));
      pidFile = join(dir, 'pids');
      const script = [
        "const { spawn } = require('node:child_process');",
        "const { renameSync, writeFileSync } = require('node:fs');",
        `const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], ${descendant});`,
        // Written whole, by rename, so a reader never sees a partial pid.
        `writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, process.pid + ' ' + child.pid);`,
        `renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});`,
        then,
      ].join('\n');
      return node(script);
    };

    /** Reads the pids the command recorded and tracks them for teardown. */
    const pids = () => {
      assert.ok(pidFile !== undefined && existsSync(pidFile), 'the command recorded no pids');
      const [command, descendant] = parsePids(pidFile);
      recorded = true;
      live.add(command);
      live.add(descendant);
      return { command, descendant };
    };

    const assertDies = async (pid: number) => {
      await waitFor(() => !isAlive(pid), `process ${pid} to die`, { timeoutMs: 2000 });
      live.delete(pid);
    };

    it('kills the command and its descendant at the deadline', async () => {
      const args = commandWithDescendant('setInterval(() => {}, 1000);');
      const started = Date.now();
      const result = execBounded(process.execPath, args, cwd, { timeoutMs: 500, maxBytes: 1024 });
      await assert.rejects(result, { code: 'ETIMEDOUT' });
      const elapsed = Date.now() - started;
      const { command, descendant } = pids();
      assert.ok(elapsed < 500 + 1000, `returned after ${elapsed} ms`);
      await assertDies(command);
      await assertDies(descendant);
    });

    /** Records each signal sent to a process group, passing it on. */
    const spyOnGroupSignals = () => {
      const kill = process.kill.bind(process);
      const groupSignals: number[] = [];
      mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid < 0) groupSignals.push(pid);
        return kill(pid, signal);
      });
      return groupSignals;
    };

    it('never signals the group after the command exits, and fails at the deadline while a descendant holds the pipes', async () => {
      const groupSignals = spyOnGroupSignals();
      const args = commandWithDescendant('process.stdout.write("out"); process.exit(0);');
      const started = Date.now();
      await assert.rejects(execBounded(process.execPath, args, cwd, { timeoutMs: 1000, maxBytes: 1024 }), { code: 'ETIMEDOUT' });
      const elapsed = Date.now() - started;
      const { command, descendant } = pids();
      assert.ok(elapsed < 1000 + 1000, `returned after ${elapsed} ms`);
      assert.deepEqual(groupSignals, []);
      await assertDies(command);
      assert.ok(isAlive(descendant), 'the descendant was killed after the command exited');
    });

    it('leaves the descendants of a command that exits on its own running, without signalling its group', async () => {
      const groupSignals = spyOnGroupSignals();
      const args = commandWithDescendant('child.unref(); process.stdout.write("out");', "{ stdio: 'ignore' }");
      const output = await execBounded(process.execPath, args, cwd, { timeoutMs: 5000, maxBytes: 1024 });
      const { descendant } = pids();
      assert.equal(output, 'out');
      assert.deepEqual(groupSignals, []);
      assert.ok(isAlive(descendant), 'the descendant was killed after the command exited');
    });

    it('kills the command and its descendant once the output passes the byte cap', async () => {
      const args = commandWithDescendant('process.stdout.write("x".repeat(4096)); setInterval(() => {}, 1000);');
      await assert.rejects(execBounded(process.execPath, args, cwd, { timeoutMs: 5000, maxBytes: 1024 }), { code: 'ENOBUFS' });
      const { command, descendant } = pids();
      await assertDies(command);
      await assertDies(descendant);
    });

    it('kills the command and its descendant when the caller receives SIGTERM, then exits by it', async () => {
      const args = commandWithDescendant('setInterval(() => {}, 1000);');
      const module = new URL('../scripts/bounded-exec.ts', import.meta.url).href;
      const callerScript = `import { execBounded } from ${JSON.stringify(module)};
await execBounded(process.execPath, ${JSON.stringify(args)}, new URL(${JSON.stringify(cwd.href)}), { timeoutMs: 10_000, maxBytes: 1024 });`;
      caller = spawn(process.execPath, ['--input-type=module', '-e', callerScript], { stdio: 'ignore' });
      const exited = once(caller, 'exit');
      const recorded = pidFile;
      await waitFor(() => recorded !== undefined && existsSync(recorded), 'the recorded pids');
      const { command, descendant } = pids();
      caller.kill('SIGTERM');
      const [code, signal] = await exited;
      assert.deepEqual({ code, signal }, { code: null, signal: 'SIGTERM' });
      await assertDies(command);
      await assertDies(descendant);
    });

    it('on Windows kills only the command at the deadline and does not wait for the pipes a descendant holds', async () => {
      const args = commandWithDescendant('setInterval(() => {}, 1000);');
      const started = Date.now();
      await assert.rejects(execBounded(process.execPath, args, cwd, { timeoutMs: 500, maxBytes: 1024 }, 'win32'), {
        code: 'ETIMEDOUT',
      });
      const elapsed = Date.now() - started;
      const { command, descendant } = pids();
      assert.ok(elapsed < 500 + 1000, `returned after ${elapsed} ms`);
      await assertDies(command);
      assert.ok(isAlive(descendant), 'the descendant was killed, so the POSIX group kill ran');
    });
  });

  it('does not signal the group of a command reaped in the same batch as the exit that raised a signal', async (t) => {
    const kill = process.kill.bind(process);
    const groupSignals: number[] = [];
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid < 0) groupSignals.push(pid);
      return kill(pid, signal);
    });
    // A listener of its own keeps the forwarded SIGTERM from being re-raised to the test process.
    const ownListener = () => {};
    process.on('SIGTERM', ownListener);
    t.after(() => process.removeListener('SIGTERM', ownListener));
    // libuv reaps every exited child before it runs their exit callbacks, in spawn order: this one's callback runs
    // while the bounded command is already reaped but has not yet emitted 'exit'.
    const other = spawn(process.execPath, node(''), { stdio: 'ignore' });
    other.on('exit', () => process.emit('SIGTERM', 'SIGTERM'));
    const result = execBounded(process.execPath, node(''), cwd, { timeoutMs: 5000, maxBytes: 1024 });
    // Blocking the event loop lets both children exit before either exit is processed, so they are reaped together.
    const until = Date.now() + 1500;
    while (Date.now() < until);
    assert.equal(await result, '');
    // Forwarding runs in a later check phase; let it run before looking for a group signal.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(groupSignals, []);
  });

  it('bounds the release scripts by default', () => {
    assert.ok(RELEASE_SCRIPT_LIMITS.timeoutMs > 0 && RELEASE_SCRIPT_LIMITS.timeoutMs <= 5 * 60_000);
    assert.ok(RELEASE_SCRIPT_LIMITS.maxBytes > 0 && RELEASE_SCRIPT_LIMITS.maxBytes <= 64 * 1024 * 1024);
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

function parsePids(file: string): number[] {
  const pids = readFileSync(file, 'utf8').split(' ').map(Number);
  // A pid of 0 or below would signal a whole process group.
  assert.ok(pids.length === 2 && pids.every((pid) => Number.isInteger(pid) && pid > 0), `bad pids in ${file}`);
  return pids;
}
