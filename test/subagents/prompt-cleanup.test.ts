import assert from 'node:assert/strict';
import fs, {
  type BigIntStats,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { createRun } from '../../extensions/subagents/run.ts';
import { fakeSpawner, gate, waitFor, waitForSpawn } from './fixtures/fake-child.ts';

const OWNED_KEY = Symbol.for('pi-fieldkit.subagents.prompt-cleanup');
const MODULE = '../../extensions/subagents/prompt-cleanup.ts';

const tempDirs: string[] = [];
const installed: Array<(...args: unknown[]) => void> = [];
after(() => {
  for (const handler of installed) process.removeListener('exit', handler);
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Evaluates the module afresh, as pi's `/reload` does. */
let evaluations = 0;
const loadFresh = (): Promise<typeof import('../../extensions/subagents/prompt-cleanup.ts')> =>
  import(`${MODULE}?evaluation=${++evaluations}`);

/** Starts from a process without the singleton, and returns the `exit` handler the next ownership installs. */
function exitHandlerInstalledBy(own: () => void): () => void {
  const before = new Set(process.listeners('exit'));
  own();
  const added = process.listeners('exit').filter((listener) => !before.has(listener));
  assert.equal(added.length, 1, 'one exit handler was installed');
  installed.push(added[0] as (...args: unknown[]) => void);
  return () => (added[0] as (code: number) => void)(0);
}

type Cleanup = Awaited<ReturnType<typeof loadFresh>>;

/** Owns what is at `path` now, as the extension does right after creating it. */
function own(cleanup: Cleanup, path: string): void {
  const identity = cleanup.identityOf(lstatSync(path, { bigint: true }));
  assert.ok(identity, `${path} is a file or a directory`);
  cleanup.ownAtExit(path, identity);
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prompt-cleanup-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  delete (globalThis as Record<symbol, unknown>)[OWNED_KEY];
});

describe('prompt files at process exit', () => {
  it('removes owned files and owned directories once they are empty, deepest first, and leaves disowned ones', async () => {
    const cleanup = await loadFresh();
    const dir = tempDir();
    const owned = join(dir, 'owned.md');
    const disowned = join(dir, 'disowned.md');
    const ownedDir = join(dir, 'prompts');
    const nestedDir = join(ownedDir, 'nested');
    const inside = join(nestedDir, 'inside.md');
    writeFileSync(owned, 'secret');
    writeFileSync(disowned, 'kept');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(inside, 'secret');

    const runExitHandler = exitHandlerInstalledBy(() => own(cleanup, ownedDir));
    for (const path of [owned, disowned, nestedDir, inside]) own(cleanup, path);
    cleanup.disownAtExit(disowned);
    runExitHandler();

    assert.equal(existsSync(owned), false);
    assert.equal(existsSync(inside), false);
    assert.equal(existsSync(nestedDir), false);
    assert.equal(existsSync(ownedDir), false);
    assert.equal(existsSync(disowned), true);
  });

  it('leaves a foreign file, directory, or symlink that replaced an owned file', async () => {
    const cleanup = await loadFresh();
    const dir = tempDir();
    const [file, directory, link] = ['file.md', 'directory.md', 'link.md'].map((name) => join(dir, name));
    const target = join(dir, 'target.md');
    writeFileSync(target, 'foreign');
    for (const path of [file, directory, link]) writeFileSync(path, 'secret');
    const runExitHandler = exitHandlerInstalledBy(() => own(cleanup, file));
    own(cleanup, directory);
    own(cleanup, link);

    // Each replacement is created while the owned file still exists, so it cannot reuse its inode.
    const foreignFile = join(dir, 'foreign-file');
    const foreignDir = join(dir, 'foreign-dir');
    writeFileSync(foreignFile, 'foreign');
    mkdirSync(foreignDir);
    writeFileSync(join(foreignDir, 'inside.md'), 'foreign');
    renameSync(foreignFile, file);
    rmSync(directory);
    renameSync(foreignDir, directory);
    rmSync(link);
    symlinkSync(target, link);
    runExitHandler();

    assert.equal(readFileSync(file, 'utf8'), 'foreign');
    assert.equal(readFileSync(join(directory, 'inside.md'), 'utf8'), 'foreign');
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), 'foreign');
  });

  it('leaves an owned directory that holds a disowned file, and the file', async () => {
    const cleanup = await loadFresh();
    const dir = tempDir();
    const ownedDir = join(dir, 'prompts');
    const disowned = join(ownedDir, 'disowned.md');
    mkdirSync(ownedDir);
    writeFileSync(disowned, 'kept');
    const runExitHandler = exitHandlerInstalledBy(() => own(cleanup, ownedDir));
    own(cleanup, disowned);
    cleanup.disownAtExit(disowned);
    runExitHandler();

    assert.equal(readFileSync(disowned, 'utf8'), 'kept');
    assert.equal(existsSync(ownedDir), true);
  });

  it('leaves a foreign directory that replaced an owned directory', async () => {
    const cleanup = await loadFresh();
    const dir = tempDir();
    const ownedDir = join(dir, 'prompts');
    mkdirSync(ownedDir);
    const runExitHandler = exitHandlerInstalledBy(() => own(cleanup, ownedDir));
    const foreignDir = join(dir, 'foreign');
    mkdirSync(foreignDir);
    rmSync(ownedDir, { recursive: true });
    renameSync(foreignDir, ownedDir);
    runExitHandler();

    assert.equal(existsSync(ownedDir), true);
  });

  for (const field of ['ctimeNs', 'birthtimeNs'] as const) {
    it(`leaves a file with the owned device and inode whose ${field} differs, as a new file on a reused inode`, async (t) => {
      const cleanup = await loadFresh();
      const dir = tempDir();
      const file = join(dir, 'owned.md');
      writeFileSync(file, 'secret');
      if (lstatSync(file, { bigint: true })[field] === 0n) {
        t.skip('this platform reports no birth time');
        return;
      }
      const runExitHandler = exitHandlerInstalledBy(() => own(cleanup, file));

      const original = fs.lstatSync;
      fs.lstatSync = ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
        const stats = original(path, options) as BigIntStats;
        if (path !== file || typeof stats.ino !== 'bigint') return stats;
        const copy = Object.assign(Object.create(Object.getPrototypeOf(stats)) as BigIntStats, stats);
        copy[field] = stats[field] + 1n;
        return copy;
      }) as typeof original;
      syncBuiltinESMExports();
      try {
        runExitHandler();
      } finally {
        fs.lstatSync = original;
        syncBuiltinESMExports();
      }
      assert.equal(readFileSync(file, 'utf8'), 'secret');
    });
  }

  it('keeps one exit handler across reloads, which share the owned paths', async () => {
    const first = await loadFresh();
    const dir = tempDir();
    const before = join(dir, 'before-reload.md');
    const afterReload = join(dir, 'after-reload.md');
    writeFileSync(before, 'secret');
    writeFileSync(afterReload, 'secret');

    const runExitHandler = exitHandlerInstalledBy(() => own(first, before));
    const listeners = process.listeners('exit').length;
    const second = await loadFresh();
    own(second, afterReload);
    assert.equal(process.listeners('exit').length, listeners, 'the reload added no exit handler');

    runExitHandler();
    assert.equal(existsSync(before), false);
    assert.equal(existsSync(afterReload), false);
  });

  it('removes the prompt file of a run whose asynchronous removal has not finished', async () => {
    const cleanup = await loadFresh();
    const dir = tempDir();
    const removal = gate({ held: true });
    const spawner = fakeSpawner({ exitOnEof: true });
    const files: string[] = [];
    const runExitHandler = exitHandlerInstalledBy(() => cleanup.disownAtExit(join(dir, 'none')));
    const run = createRun({
      agentId: 'a1',
      type: 'worker',
      description: 'd',
      prompt: 'p',
      systemPrompt: 'secret prompt\n',
      systemPromptDir: dir,
      spawn: spawner.spawn,
      removeSystemPromptFile: removal.hook,
      buildLaunch: ({ systemPromptFile }) => {
        files.push(systemPromptFile);
        return { command: 'fake-pi', args: [] };
      },
    });
    run.start();
    await waitForSpawn(spawner, 1);
    void run.stop();
    await waitFor(() => removal.calls.length === 1, 'the removal to start');
    assert.equal(existsSync(files[0]), true, 'the removal is held');

    runExitHandler();
    assert.equal(existsSync(files[0]), false);
  });

  for (const code of ['EACCES', 'EIO']) {
    it(`keeps the prompt file of a run owned for the exit handler when its asynchronous lstat fails with ${code}`, async () => {
      const cleanup = await loadFresh();
      const dir = tempDir();
      const spawner = fakeSpawner({ exitOnEof: true });
      const files: string[] = [];
      const runExitHandler = exitHandlerInstalledBy(() => cleanup.disownAtExit(join(dir, 'none')));
      const original = fs.promises.lstat;
      // Through the builtin module seam: the lookup of the prompt file fails other than for a missing file.
      fs.promises.lstat = (async (path: fs.PathLike, options?: fs.StatOptions) => {
        if (path === files[0]) throw Object.assign(new Error(`${code}: simulated`), { code });
        return original(path, options);
      }) as typeof original;
      syncBuiltinESMExports();
      try {
        const run = createRun({
          agentId: 'a1',
          type: 'worker',
          description: 'd',
          prompt: 'p',
          systemPrompt: 'secret prompt\n',
          systemPromptDir: dir,
          spawn: spawner.spawn,
          buildLaunch: ({ systemPromptFile }) => {
            files.push(systemPromptFile);
            return { command: 'fake-pi', args: [] };
          },
        });
        run.start();
        await waitForSpawn(spawner, 1);
        await run.stop();
        await run.whenClosed();
      } finally {
        fs.promises.lstat = original;
        syncBuiltinESMExports();
      }
      assert.equal(existsSync(files[0]!), true, 'the failed lookup removed nothing');

      runExitHandler();
      assert.equal(existsSync(files[0]!), false, 'the exit handler still owns and removes it');
    });
  }
});
