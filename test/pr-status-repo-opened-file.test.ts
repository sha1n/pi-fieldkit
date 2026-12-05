import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it, type TestContext } from 'node:test';
import * as repo from '../extensions/pr-status/repo.ts';
import { detectRepo, findGitDir, readHead, type Exec } from '../extensions/pr-status/repo.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'pr-status-opened-')));
  dirs.push(d);
  return d;
};

const KIB = 1024;
const maxBytes = (): number => (repo as { MAX_GIT_FILE_BYTES?: number }).MAX_GIT_FILE_BYTES ?? Number.NaN;
const PROMPT_MS = 2_000;
const TIMED_OUT = Symbol('timed out');

/** Settles with the call's result, or TIMED_OUT when it has not settled within PROMPT_MS. */
async function withinDeadline<T>(call: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), PROMPT_MS);
  });
  try {
    return await Promise.race([call, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Creates a FIFO; on cleanup, releases any reader still blocked opening it so the test process can exit. */
function makeFifo(t: TestContext, path: string): boolean {
  try {
    execFileSync('mkfifo', [path], { stdio: 'ignore' });
  } catch {
    t.skip('this platform cannot create a FIFO (no mkfifo)');
    return false;
  }
  t.after(() => {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {
      // No reader is waiting.
    }
  });
  return true;
}

/** Records every path opened through node:fs/promises `open`, which lib/bounded-read.ts imports by name. */
function recordOpens(t: TestContext): string[] {
  const opened: string[] = [];
  const original = fsPromises.open;
  t.mock.method(fsPromises, 'open', (path: Parameters<typeof original>[0], ...rest: unknown[]) => {
    opened.push(String(path));
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return opened;
}

const DEVICE = '/dev/null';

describe('pr-status git metadata reads: no open of a non-regular file', () => {
  const exec: Exec = async (command) =>
    command === 'git'
      ? { code: 0, stdout: 'origin\thttps://github.com/owner/name.git (fetch)\n', stderr: '' }
      : { code: 1, stdout: '', stderr: '' };

  it('does not open a HEAD that is a symbolic link to a character device', async (t) => {
    const gitDir = join(tmp(), '.git');
    mkdirSync(gitDir);
    const head = join(gitDir, 'HEAD');
    symlinkSync(DEVICE, head);
    const opened = recordOpens(t);
    assert.equal(await readHead(gitDir), undefined);
    assert.deepEqual(
      opened.filter((p) => p === head || p === DEVICE),
      [],
      'HEAD was opened',
    );
  });

  it('does not open a HEAD that is a FIFO', async (t) => {
    const gitDir = join(tmp(), '.git');
    mkdirSync(gitDir);
    const head = join(gitDir, 'HEAD');
    if (!makeFifo(t, head)) return;
    const opened = recordOpens(t);
    assert.equal(await withinDeadline(readHead(gitDir)), undefined);
    assert.deepEqual(
      opened.filter((p) => p === head),
      [],
      'HEAD was opened',
    );
  });

  it('does not open a HEAD that is a directory', async (t) => {
    const gitDir = join(tmp(), '.git');
    const head = join(gitDir, 'HEAD');
    mkdirSync(head, { recursive: true });
    const opened = recordOpens(t);
    assert.equal(await readHead(gitDir), undefined);
    assert.deepEqual(
      opened.filter((p) => p === head),
      [],
      'HEAD was opened',
    );
  });

  it('does not open a gh hosts.yml that is a symbolic link to a character device', async (t) => {
    const configDir = tmp();
    const hosts = join(configDir, 'hosts.yml');
    symlinkSync(DEVICE, hosts);
    const opened = recordOpens(t);
    assert.deepEqual(await detectRepo(tmp(), exec, { GH_CONFIG_DIR: configDir }), ['github.com/owner/name']);
    assert.deepEqual(
      opened.filter((p) => p === hosts || p === DEVICE),
      [],
      'hosts.yml was opened',
    );
  });

  it('does not open a gh hosts.yml that is a FIFO', async (t) => {
    const configDir = tmp();
    const hosts = join(configDir, 'hosts.yml');
    if (!makeFifo(t, hosts)) return;
    const opened = recordOpens(t);
    assert.deepEqual(await withinDeadline(detectRepo(tmp(), exec, { GH_CONFIG_DIR: configDir })), ['github.com/owner/name']);
    assert.deepEqual(
      opened.filter((p) => p === hosts),
      [],
      'hosts.yml was opened',
    );
  });

  it('still opens a HEAD that is a symbolic link to a regular file', async (t) => {
    const base = tmp();
    const gitDir = join(base, '.git');
    mkdirSync(gitDir);
    writeFileSync(join(base, 'head-target'), 'ref: refs/heads/linked\n');
    symlinkSync(join(base, 'head-target'), join(gitDir, 'HEAD'));
    const opened = recordOpens(t);
    assert.equal((await readHead(gitDir))?.ref, 'ref: refs/heads/linked');
    assert.ok(opened.length > 0, 'the open was not observed, so the other tests in this group prove nothing');
  });
});

describe('pr-status git metadata reads: opened-file checks', () => {
  it('exports MAX_GIT_FILE_BYTES as 64 KiB', () => {
    assert.equal(maxBytes(), 64 * KIB);
  });

  describe('readHead', () => {
    it('returns promptly with undefined when HEAD is a FIFO', async (t) => {
      const gitDir = join(tmp(), '.git');
      mkdirSync(gitDir);
      if (!makeFifo(t, join(gitDir, 'HEAD'))) return;
      const result = await withinDeadline(readHead(gitDir));
      assert.notEqual(result, TIMED_OUT, `readHead blocked on a FIFO HEAD for over ${PROMPT_MS} ms`);
      assert.equal(result, undefined);
    });

    it('treats a HEAD that is a directory as unreadable', async () => {
      const gitDir = join(tmp(), '.git');
      mkdirSync(join(gitDir, 'HEAD'), { recursive: true });
      assert.equal(await readHead(gitDir), undefined);
    });

    it('treats a HEAD longer than MAX_GIT_FILE_BYTES as unreadable', async () => {
      const gitDir = join(tmp(), '.git');
      mkdirSync(gitDir);
      const ref = 'ref: refs/heads/main\n';
      writeFileSync(join(gitDir, 'HEAD'), ref + ' '.repeat(64 * KIB + 1 - ref.length));
      assert.equal(await readHead(gitDir), undefined);
    });

    it('still reads a HEAD at the cap', async () => {
      const gitDir = join(tmp(), '.git');
      mkdirSync(gitDir);
      const ref = 'ref: refs/heads/main\n';
      writeFileSync(join(gitDir, 'HEAD'), ref + ' '.repeat(64 * KIB - ref.length));
      assert.equal((await readHead(gitDir))?.ref, 'ref: refs/heads/main');
    });

    it('follows a HEAD that is a symbolic link to a regular file', async () => {
      const base = tmp();
      const gitDir = join(base, '.git');
      mkdirSync(gitDir);
      writeFileSync(join(base, 'head-target'), 'ref: refs/heads/linked\n');
      symlinkSync(join(base, 'head-target'), join(gitDir, 'HEAD'));
      assert.equal((await readHead(gitDir))?.ref, 'ref: refs/heads/linked');
    });
  });

  describe('findGitDir', () => {
    it('returns promptly when .git is a FIFO, finding no git directory there', async (t) => {
      const base = tmp();
      if (!makeFifo(t, join(base, '.git'))) return;
      const result = await withinDeadline(findGitDir(base));
      assert.notEqual(result, TIMED_OUT, `findGitDir blocked on a FIFO .git for over ${PROMPT_MS} ms`);
      assert.notEqual(result, join(base, '.git'));
    });

    it('treats a .git file longer than MAX_GIT_FILE_BYTES as unreadable', async () => {
      const base = tmp();
      const line = 'gitdir: /elsewhere/worktrees/w\n';
      writeFileSync(join(base, '.git'), line + ' '.repeat(64 * KIB + 1 - line.length));
      assert.notEqual(await findGitDir(base), '/elsewhere/worktrees/w');
    });

    it('still reads the gitdir line of a .git file', async () => {
      const base = tmp();
      writeFileSync(join(base, '.git'), 'gitdir: /elsewhere/worktrees/w\n');
      assert.equal(await findGitDir(base), '/elsewhere/worktrees/w');
    });

    it('follows a .git that is a symbolic link to a gitdir file', async () => {
      const base = tmp();
      const checkout = join(base, 'checkout');
      mkdirSync(checkout);
      writeFileSync(join(base, 'gitfile'), 'gitdir: /elsewhere/worktrees/linked\n');
      symlinkSync(join(base, 'gitfile'), join(checkout, '.git'));
      assert.equal(await findGitDir(checkout), '/elsewhere/worktrees/linked');
    });
  });

  describe('detectRepo', () => {
    const exec: Exec = async (command) =>
      command === 'git'
        ? { code: 0, stdout: 'origin\thttps://github.com/owner/name.git (fetch)\n', stderr: '' }
        : { code: 1, stdout: '', stderr: '' };

    it('returns promptly when the gh hosts.yml is a FIFO', async (t) => {
      const configDir = tmp();
      if (!makeFifo(t, join(configDir, 'hosts.yml'))) return;
      const result = await withinDeadline(detectRepo(tmp(), exec, { GH_CONFIG_DIR: configDir }));
      assert.notEqual(result, TIMED_OUT, `detectRepo blocked on a FIFO hosts.yml for over ${PROMPT_MS} ms`);
      assert.deepEqual(result, ['github.com/owner/name']);
    });
  });
});
