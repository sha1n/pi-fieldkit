import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it, type TestContext } from 'node:test';

type BranchModule = { readGitBranch?: (cwd: string) => unknown; MAX_HEAD_BYTES?: unknown };
// A specifier in a variable keeps the typecheck from requiring the module before it exists.
const BRANCH_MODULE = '../extensions/footer/branch.ts';
const branchModule = (await import(BRANCH_MODULE).catch(() => ({}))) as BranchModule;

function readGitBranch(cwd: string): unknown {
  assert.equal(typeof branchModule.readGitBranch, 'function', 'extensions/footer/branch.ts must export readGitBranch');
  return branchModule.readGitBranch!(cwd);
}

type PiProvider = { getGitBranch(): string | null; dispose(): void };
const piModuleUrl = new URL('./core/footer-data-provider.js', import.meta.resolve('@earendil-works/pi-coding-agent'));
const { FooterDataProvider } = (await import(piModuleUrl.href)) as { FooterDataProvider: new (cwd: string) => PiProvider };

/** What pi 1.8.0's footer data provider reports for `cwd` (footer-data-provider.js getGitBranch). */
function piBranch(cwd: string): string | null {
  const provider = new FooterDataProvider(cwd);
  try {
    return provider.getGitBranch();
  } finally {
    provider.dispose();
  }
}

const KIB = 1024;
const READER = fileURLToPath(new URL('./fixtures/footer-branch-reader.ts', import.meta.url));
const DEADLINE_MS = 5_000;
const TIMED_OUT = Symbol('timed out');

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'footer-branch-')));
  dirs.push(d);
  return d;
};

/** A main checkout at `<base>/repo` whose HEAD holds `head`. */
function mainRepo(head: string): { base: string; repo: string; gitDir: string } {
  const base = tmp();
  const repo = join(base, 'repo');
  const gitDir = join(repo, '.git');
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, 'HEAD'), head);
  return { base, repo, gitDir };
}

/** A linked worktree at `<base>/wt` of the checkout at `<base>/repo`, as `git worktree add` lays it out. */
function linkedWorktree(gitdirLine: (base: string) => string, head = 'ref: refs/heads/wt-branch\n') {
  const { base, gitDir } = mainRepo('ref: refs/heads/main\n');
  const admin = join(gitDir, 'worktrees', 'wt');
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, 'HEAD'), head);
  writeFileSync(join(admin, 'commondir'), '../..\n');
  const wt = join(base, 'wt');
  mkdirSync(wt);
  writeFileSync(join(wt, '.git'), gitdirLine(base));
  return { base, wt, admin };
}

/** Creates a FIFO; on cleanup, releases any reader still blocked opening it. */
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

/**
 * Reads the branch for `cwd` in a child process with the given reader; TIMED_OUT when it has not answered within
 * DEADLINE_MS, so a read that blocks fails the test instead of hanging the suite.
 */
function readInChild(cwd: string, source: 'package' | 'pi'): Promise<{ branch: unknown } | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [READER], {
      env: { ...process.env, FOOTER_BRANCH_CWD: cwd, FOOTER_BRANCH_SOURCE: source },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      err += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, DEADLINE_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) resolve(TIMED_OUT);
      else if (code !== 0) reject(new Error(`branch reader exited with ${code}: ${err.slice(0, 2000)}`));
      else resolve(JSON.parse(out) as { branch: unknown });
    });
  });
}

describe('footer branch reader: same branch as pi for ordinary repositories', () => {
  it('exports MAX_HEAD_BYTES as 4 KiB', () => {
    assert.equal(branchModule.MAX_HEAD_BYTES, 4 * KIB);
  });

  it('reads synchronously, as the footer mounts', () => {
    const { repo } = mainRepo('ref: refs/heads/main\n');
    const result = readGitBranch(repo);
    assert.equal(typeof result, 'string', 'readGitBranch must return the branch, not a promise');
  });

  const cases: Array<[string, () => string, string | null]> = [
    ['a branch', () => mainRepo('ref: refs/heads/main\n').repo, 'main'],
    ['a branch with slashes', () => mainRepo('ref: refs/heads/user/ENG-1/x\n').repo, 'user/ENG-1/x'],
    ['surrounding whitespace and CRLF', () => mainRepo('  ref: refs/heads/topic \r\n').repo, 'topic'],
    [
      'a subdirectory of the checkout',
      () => {
        const { repo } = mainRepo('ref: refs/heads/main\n');
        const sub = join(repo, 'a', 'b');
        mkdirSync(sub, { recursive: true });
        return sub;
      },
      'main',
    ],
    ['a detached HEAD', () => mainRepo('0123456789abcdef0123456789abcdef01234567\n').repo, 'detached'],
    ['a HEAD naming a non-branch ref', () => mainRepo('ref: refs/remotes/origin/main\n').repo, 'detached'],
    ['an empty HEAD', () => mainRepo('').repo, 'detached'],
    ['a linked worktree with a relative gitdir', () => linkedWorktree(() => 'gitdir: ../repo/.git/worktrees/wt\n').wt, 'wt-branch'],
    [
      'a linked worktree with an absolute gitdir',
      () => linkedWorktree((base) => `gitdir: ${join(base, 'repo/.git/worktrees/wt')}\n`).wt,
      'wt-branch',
    ],
    [
      'a detached linked worktree',
      () => linkedWorktree(() => 'gitdir: ../repo/.git/worktrees/wt\n', '0123456789abcdef0123456789abcdef01234567\n').wt,
      'detached',
    ],
    [
      'a HEAD that is a symbolic link to a regular file',
      () => {
        const { base, repo, gitDir } = mainRepo('');
        rmSync(join(gitDir, 'HEAD'));
        writeFileSync(join(base, 'head-target'), 'ref: refs/heads/linked\n');
        symlinkSync(join(base, 'head-target'), join(gitDir, 'HEAD'));
        return repo;
      },
      'linked',
    ],
    ['no repository', () => tmp(), null],
    [
      'a .git directory without HEAD',
      () => {
        const { repo, gitDir } = mainRepo('');
        rmSync(join(gitDir, 'HEAD'));
        return repo;
      },
      null,
    ],
    [
      'a .git file whose gitdir has no HEAD',
      () => {
        const { wt, admin } = linkedWorktree(() => 'gitdir: ../repo/.git/worktrees/wt\n');
        rmSync(join(admin, 'HEAD'));
        return wt;
      },
      null,
    ],
    [
      'a .git file without a gitdir line',
      () => {
        const dir = tmp();
        writeFileSync(join(dir, '.git'), 'not a gitdir\n');
        return dir;
      },
      null,
    ],
    [
      'a HEAD that is a directory',
      () => {
        const { repo, gitDir } = mainRepo('');
        rmSync(join(gitDir, 'HEAD'));
        mkdirSync(join(gitDir, 'HEAD'));
        return repo;
      },
      null,
    ],
  ];
  for (const [name, setup, expected] of cases) {
    it(`reports what pi reports for ${name}`, () => {
      const cwd = setup();
      assert.equal(piBranch(cwd), expected, 'the fixture no longer matches pi; re-pin the case');
      assert.equal(readGitBranch(cwd), expected);
    });
  }
});

describe('footer branch reader: bounded reads of repository files', () => {
  it('still reads a HEAD of exactly MAX_HEAD_BYTES', () => {
    const ref = 'ref: refs/heads/main\n';
    const { repo } = mainRepo(ref + ' '.repeat(4 * KIB - ref.length));
    assert.equal(readGitBranch(repo), 'main');
  });

  it('treats a HEAD one byte over MAX_HEAD_BYTES as unreadable', () => {
    const ref = 'ref: refs/heads/main\n';
    const { repo } = mainRepo(ref + ' '.repeat(4 * KIB + 1 - ref.length));
    assert.equal(piBranch(repo), 'main', 'pi reads the whole file');
    assert.equal(readGitBranch(repo), null);
  });

  it('treats a .git file over MAX_HEAD_BYTES as unreadable', () => {
    const { wt } = linkedWorktree(() => `gitdir: ../repo/.git/worktrees/wt\n${' '.repeat(4 * KIB)}`);
    assert.equal(piBranch(wt), 'wt-branch', 'pi reads the whole file');
    assert.notEqual(readGitBranch(wt), 'wt-branch');
  });

  it('returns null promptly when HEAD is a FIFO', async (t) => {
    const { repo, gitDir } = mainRepo('');
    rmSync(join(gitDir, 'HEAD'));
    if (!makeFifo(t, join(gitDir, 'HEAD'))) return;
    const result = await readInChild(repo, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader blocked on a FIFO HEAD for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: null });
  });

  it('returns null promptly when HEAD is a symbolic link to a FIFO', async (t) => {
    const { base, repo, gitDir } = mainRepo('');
    rmSync(join(gitDir, 'HEAD'));
    if (!makeFifo(t, join(base, 'fifo'))) return;
    symlinkSync(join(base, 'fifo'), join(gitDir, 'HEAD'));
    const result = await readInChild(repo, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader blocked on a linked FIFO for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: null });
  });

  it('returns null promptly when HEAD is a symbolic link to an endless character device', async (t) => {
    const { repo, gitDir } = mainRepo('');
    rmSync(join(gitDir, 'HEAD'));
    try {
      symlinkSync('/dev/zero', join(gitDir, 'HEAD'));
    } catch {
      t.skip('this platform has no /dev/zero');
      return;
    }
    const result = await readInChild(repo, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader read /dev/zero for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: null });
  });

  it('returns promptly when .git is a FIFO', async (t) => {
    const dir = tmp();
    if (!makeFifo(t, join(dir, '.git'))) return;
    const result = await readInChild(dir, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader blocked on a FIFO .git for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: null });
  });

  it('returns null promptly when the gitdir of a .git file names a FIFO HEAD', async (t) => {
    const { wt, admin } = linkedWorktree(() => 'gitdir: ../repo/.git/worktrees/wt\n');
    rmSync(join(admin, 'HEAD'));
    if (!makeFifo(t, join(admin, 'HEAD'))) return;
    const result = await readInChild(wt, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader blocked on a worktree FIFO HEAD for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: null });
  });

  it('is not blocked by a FIFO commondir, which the branch does not depend on', async (t) => {
    const { wt, admin } = linkedWorktree(() => 'gitdir: ../repo/.git/worktrees/wt\n');
    rmSync(join(admin, 'commondir'));
    if (!makeFifo(t, join(admin, 'commondir'))) return;
    const result = await readInChild(wt, 'package');
    assert.notEqual(result, TIMED_OUT, `the branch reader blocked on a FIFO commondir for over ${DEADLINE_MS} ms`);
    assert.deepEqual(result, { branch: 'wt-branch' });
  });
});
