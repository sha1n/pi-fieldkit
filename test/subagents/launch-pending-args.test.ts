import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createRun, type Run } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

const CHILD = join(import.meta.dirname, 'fixtures', 'scripted-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

const pending = (h: { requested: () => boolean }) => waitFor(h.requested, 'the launch arguments request', { timeoutMs: 20_000 });

/** A run whose launch arguments, asked for once its prompt file is written, stay pending until the test settles them. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'launch-pending-args-'));
  tempDirs.push(dir);
  const spawns: Array<readonly string[]> = [];
  let requested = false;
  let resolve!: (args: readonly string[]) => void;
  let reject!: (error: Error) => void;
  const args = new Promise<readonly string[]>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const run: Run = createRun({
    agentId: 'aaaaa1',
    type: 'general-purpose',
    description: 'pending',
    prompt: 'p',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: dir,
    buildLaunch: () => ({
      command: process.execPath,
      args: () => {
        requested = true;
        return args;
      },
      cwd: import.meta.dirname,
      env: { ...process.env, STUB_OPTIONS: '{}' },
    }),
    spawn: asSpawn((command: string, spawnArgs: readonly string[], options: Record<string, unknown>) => {
      spawns.push(spawnArgs);
      const proc = nodeSpawn(command, spawnArgs, options);
      spawned.push(proc);
      return proc;
    }),
    requestTimeoutMs: 2_000,
    abortGraceMs: 1_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
  });
  return { run, spawns, resolve, reject, requested: () => requested, files: () => readdirSync(dir) };
}

describe('a launch whose arguments are still pending', () => {
  it('spawns nothing until they resolve, then spawns with them', async () => {
    const h = harness();
    h.run.start();
    await pending(h);
    await flush();
    assert.equal(h.run.state, 'starting');
    assert.deepEqual(h.spawns, []);
    h.resolve([CHILD]);
    assert.equal(await h.run.whenTerminal(), 'completed');
    assert.deepEqual(h.spawns, [[CHILD]]);
    await h.run.whenClosed();
  });

  it('spawns nothing when the run is stopped before they resolve', async () => {
    const h = harness();
    h.run.start();
    await pending(h);
    assert.equal(await h.run.stop(), 'stopped');
    h.resolve([CHILD]);
    await flush();
    assert.deepEqual(h.spawns, []);
    await h.run.whenClosed();
    assert.deepEqual(h.files(), []);
  });

  it('spawns nothing when the run is interrupted, as at a session end, before they resolve', async () => {
    const h = harness();
    h.run.start();
    await pending(h);
    assert.equal(h.run.interrupt(), 'interrupted');
    h.resolve([CHILD]);
    await flush();
    assert.deepEqual(h.spawns, []);
    await h.run.whenClosed();
  });

  it('fails the run when they reject', async () => {
    const h = harness();
    h.run.start();
    await pending(h);
    h.reject(new Error('no arguments'));
    assert.equal(await h.run.whenTerminal(), 'failed');
    assert.match(h.run.reason ?? '', /no arguments/);
    assert.deepEqual(h.spawns, []);
    await h.run.whenClosed();
  });
});
