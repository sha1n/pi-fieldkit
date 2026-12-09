import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs, {
  type BigIntStats,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { createRun } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];

after(() => {
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs a stub child to completion with the run's default prompt file removal. `tamper` runs once the prompt file is
 * written and before the child starts, with the prompt file's path and a scratch directory outside the prompt directory.
 */
async function completedRun(tamper: (promptFile: string, scratch: string) => void = () => {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'owned-prompt-cleanup-')));
  tempDirs.push(root);
  const promptDir = join(root, 'prompts');
  const scratch = join(root, 'scratch');
  mkdirSync(promptDir, { mode: 0o700 });
  mkdirSync(scratch, { mode: 0o700 });
  let promptFile: string | undefined;
  const run = createRun({
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'cleans up its prompt file',
    prompt: 'p',
    systemPrompt: 'You are a test subagent.\n',
    systemPromptDir: promptDir,
    buildLaunch: ({ systemPromptFile }) => {
      promptFile = systemPromptFile;
      return {
        command: process.execPath,
        // Called after the prompt file is written, before the child is spawned.
        args: async () => {
          tamper(systemPromptFile, scratch);
          return [STUB];
        },
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: '{}' },
      };
    },
    spawn: asSpawn((command: string, args: readonly string[], options: Record<string, unknown>) => {
      const proc = nodeSpawn(command, args, options);
      spawned.push(proc);
      return proc;
    }),
    requestTimeoutMs: 2_000,
    abortGraceMs: 1_000,
    stdinCloseGraceMs: 200,
    sigtermGraceMs: 200,
  });
  run.start();
  assert.equal(await run.whenTerminal(), 'completed');
  await run.whenClosed();
  assert.ok(promptFile, 'a prompt file was named');
  return { promptDir, promptFile, scratch };
}

describe('the prompt file of a run, when the run ends', () => {
  it('is removed when it is still the file the run created', async () => {
    const { promptDir } = await completedRun();
    assert.deepEqual(readdirSync(promptDir), []);
  });

  it('is left in place when a foreign file replaced it', async () => {
    const { promptFile } = await completedRun((file, scratch) => {
      // Created while the prompt file still exists, so it cannot reuse its inode.
      const foreign = join(scratch, 'foreign');
      writeFileSync(foreign, 'foreign');
      renameSync(foreign, file);
    });
    assert.equal(readFileSync(promptFile, 'utf8'), 'foreign');
  });

  it('is left in place when a symbolic link replaced it, and so is the link target', async () => {
    let target = '';
    const { promptFile } = await completedRun((file, scratch) => {
      target = join(scratch, 'target');
      writeFileSync(target, 'foreign');
      const link = join(scratch, 'link');
      symlinkSync(target, link);
      renameSync(link, file);
    });
    assert.equal(lstatSync(promptFile).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), 'foreign');
  });

  it('leaves a foreign entry beside it in the prompt directory', async () => {
    const { promptDir } = await completedRun((file) => writeFileSync(join(dirname(file), 'foreign.md'), 'foreign'));
    assert.deepEqual(readdirSync(promptDir), ['foreign.md']);
  });
});

const restoreFs: Array<() => void> = [];
afterEach(() => {
  for (const restore of restoreFs.splice(0)) restore();
});

type TimeField = 'ctimeNs' | 'birthtimeNs';

/** `stats` with `field` one nanosecond later: what `lstat` shows of a file created anew on a reused device and inode. */
function later(stats: BigIntStats, field: TimeField): BigIntStats {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(stats)) as BigIntStats, stats);
  copy[field] = stats[field] + 1n;
  return copy;
}

/**
 * From the moment it is called, every bigint `fs.promises.lstat` of `path` reports `field` one nanosecond later, as for
 * a different file that reuses the device and inode of the one created there. Patched through the builtin module seam.
 */
function reuseIdentityOf(path: string, field: TimeField): void {
  const original = fs.promises.lstat;
  fs.promises.lstat = (async (target: fs.PathLike, options?: fs.StatOptions) => {
    const stats = await original(target, options as fs.StatOptions & { bigint: true });
    return target === path && typeof stats.ino === 'bigint' ? later(stats, field) : stats;
  }) as typeof original;
  syncBuiltinESMExports();
  restoreFs.push(() => {
    fs.promises.lstat = original;
    syncBuiltinESMExports();
  });
}

describe('the prompt file of a run, when another file reuses its device and inode', () => {
  it('is left in place when its change time differs from the one recorded after the write', async () => {
    const { promptFile } = await completedRun((file) => reuseIdentityOf(file, 'ctimeNs'));
    assert.equal(readFileSync(promptFile, 'utf8'), 'You are a test subagent.\n');
  });

  it('is left in place when its birth time differs from the one recorded', async (t) => {
    const probe = join(realpathSync(mkdtempSync(join(tmpdir(), 'owned-prompt-cleanup-birthtime-'))), 'probe');
    tempDirs.push(dirname(probe));
    writeFileSync(probe, '');
    if (lstatSync(probe, { bigint: true }).birthtimeNs === 0n) {
      t.skip('this platform reports no birth time');
      return;
    }
    const { promptFile } = await completedRun((file) => reuseIdentityOf(file, 'birthtimeNs'));
    assert.equal(readFileSync(promptFile, 'utf8'), 'You are a test subagent.\n');
  });

  it('is removed when nothing but its access time changed since the write', async () => {
    const { promptDir } = await completedRun((file) => {
      readFileSync(file);
    });
    assert.deepEqual(readdirSync(promptDir), []);
  });
});

describe('the prompt file of a run whose write failed, when another file reuses its device and inode', () => {
  it('is left in place when its birth time differs from the one the creation recorded', async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'owned-prompt-cleanup-failed-write-')));
    tempDirs.push(root);
    const promptDir = join(root, 'prompts');
    mkdirSync(promptDir, { mode: 0o700 });
    writeFileSync(join(root, 'probe'), '');
    if (lstatSync(join(root, 'probe'), { bigint: true }).birthtimeNs === 0n) {
      t.skip('this platform reports no birth time');
      return;
    }

    // The write fails after the file was created, through the FileHandle every handle of the process shares.
    const probe = await fs.promises.open(join(root, 'probe'), 'r');
    const handleProto = Object.getPrototypeOf(probe) as { writeFile: (...args: unknown[]) => Promise<void> };
    await probe.close();
    const originalWriteFile = handleProto.writeFile;
    handleProto.writeFile = () => Promise.reject(new Error('no space left on the device'));
    restoreFs.push(() => {
      handleProto.writeFile = originalWriteFile;
    });

    let promptFile: string | undefined;
    const run = createRun({
      agentId: 'abc123',
      type: 'general-purpose',
      description: 'fails to write its prompt file',
      prompt: 'p',
      systemPrompt: 'You are a test subagent.\n',
      systemPromptDir: promptDir,
      buildLaunch: ({ systemPromptFile }) => {
        promptFile = systemPromptFile;
        reuseIdentityOf(systemPromptFile, 'birthtimeNs');
        return { command: process.execPath, args: [STUB], cwd: import.meta.dirname };
      },
      spawn: asSpawn(() => {
        throw new Error('no child may be spawned');
      }),
    });
    run.start();
    assert.equal(await run.whenTerminal(), 'failed');
    await run.whenClosed();
    assert.ok(promptFile, 'a prompt file was named');
    assert.equal(lstatSync(promptFile).isFile(), true, 'the file with the other birth time is left');
  });
});
