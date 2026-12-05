import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { detectRepo, findGitDir, ghHosts, normalizeHost, readHead, remoteRepos, type Exec } from '../extensions/pr-status/repo.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  // git records real paths, and tmpdir() is behind a symlink on macOS.
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'pr-status-repo-')));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();

// Isolates the repositories from the user's global git configuration.
process.env.GIT_CONFIG_GLOBAL = join(tmp(), 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';

function repo(...remotes: string[]) {
  const root = tmp();
  git(root, 'init', '-q', '-b', 'main');
  remotes.forEach((url, i) => {
    git(root, 'remote', 'add', `r${i}`, url);
  });
  return root;
}

const realExec: Exec = (command, args, options) =>
  new Promise((resolve) =>
    execFile(command, args, { cwd: options?.cwd }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }),
    ),
  );

/** Answers `ssh -G` from `aliases` the way an ~/.ssh/config Host entry would, and runs everything else for real. */
function withSshAliases(aliases: Record<string, string>, log: string[] = []): Exec {
  return async (command, args, options) => {
    log.push([command, ...args].join(' '));
    if (command === 'ssh' && args[0] === '-G') {
      const host = args.at(-1)!;
      return { code: 0, stdout: `user git\nhostname ${aliases[host] ?? host}\nport 22\n`, stderr: '' };
    }
    return realExec(command, args, options);
  };
}

const isGitHubRepo = async (cwd: string, exec: Exec, env: Record<string, string | undefined>) =>
  (await detectRepo(cwd, exec, env)).length > 0;

const noGhConfig = () => ({ GH_CONFIG_DIR: tmp() });

describe('remoteRepos', () => {
  const remote = (host: string, owner: string, name: string, ssh: boolean) => ({ host, owner, name, ssh });

  it('resolves each remote from its fetch URL, as gh does', () => {
    const out = 'origin\tgit@github.com:o/r.git (fetch)\norigin\tgit@github.com:o/x.git (push)\nup\thttps://x.org/u/v (fetch)\n';
    assert.deepEqual(remoteRepos(out), [remote('github.com', 'o', 'r', true), remote('x.org', 'u', 'v', false)]);
  });

  it('falls back to the push URL of a remote without a fetch URL', () => {
    assert.deepEqual(remoteRepos('origin\tgit@github.com:o/x.git (push)\n'), [remote('github.com', 'o', 'x', true)]);
  });

  it('falls back to the push URL when the fetch URL names no repository', () => {
    const out = 'origin\thttps://github.com/o (fetch)\norigin\tgit@github.com:o/x.git (push)\n';
    assert.deepEqual(remoteRepos(out), [remote('github.com', 'o', 'x', true)]);
  });

  it('keeps a fetch URL that names a repository on any host', () => {
    const out = 'origin\thttps://gitlab.com/o/r (fetch)\norigin\tgit@github.com:o/x.git (push)\n';
    assert.deepEqual(remoteRepos(out), [remote('gitlab.com', 'o', 'r', false)]);
  });

  it('requires exactly an owner and a repository in the path', () => {
    for (const url of ['https://github.com/o', 'https://github.com/', 'https://github.com/o/r/extra', 'https://github.com/o//r']) {
      assert.deepEqual(remoteRepos(`origin\t${url} (fetch)\n`), [], url);
    }
    assert.deepEqual(remoteRepos('origin\thttps://github.com/o/r.git/ (fetch)\n'), [remote('github.com', 'o', 'r', false)]);
  });

  it('reads scp-like syntax with any user, or none, as SSH', () => {
    assert.deepEqual(remoteRepos('origin\tme@github.com:o/r.git (fetch)\n'), [remote('github.com', 'o', 'r', true)]);
    assert.deepEqual(remoteRepos('origin\tgithub.com:o/r (fetch)\n'), [remote('github.com', 'o', 'r', true)]);
  });
});

describe('normalizeHost', () => {
  it('folds case, a trailing dot and github.com subdomains', () => {
    assert.equal(normalizeHost('GitHub.COM.'), 'github.com');
    assert.equal(normalizeHost('ssh.github.com'), 'github.com');
    assert.equal(normalizeHost('www.github.com'), 'github.com');
    assert.equal(normalizeHost('GHE.example.com'), 'ghe.example.com');
  });
});

describe('ghHosts', () => {
  it('reads the top-level host keys of gh hosts.yml', () => {
    const yml = ['github.com:', '    user: me', 'ghe.example.com:', '    user: me', ''].join('\n');
    assert.deepEqual(ghHosts(yml), ['github.com', 'ghe.example.com']);
  });
});

describe('findGitDir', () => {
  it('finds the git directory of a main checkout from a subdirectory', async () => {
    const root = repo();
    mkdirSync(join(root, 'src'));
    assert.equal(await findGitDir(join(root, 'src')), join(root, '.git'));
  });

  it('follows a linked worktree to its own git directory', async () => {
    const main = repo();
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'init');
    const wt = join(tmp(), 'wt');
    git(main, 'worktree', 'add', '-q', wt);
    assert.equal(await findGitDir(wt), join(main, '.git', 'worktrees', 'wt'));
  });

  it('returns undefined outside a repository', async () => {
    assert.equal(await findGitDir(tmp()), undefined);
  });
});

describe('detectRepo', () => {
  it('names the repositories gh can resolve, from fetch URLs', async () => {
    const root = repo('git@github.com:o/r.git', 'https://gitlab.com/o/x.git');
    git(root, 'remote', 'set-url', '--push', 'r0', 'git@github.com:o/elsewhere.git');
    assert.deepEqual(await detectRepo(root, realExec, noGhConfig()), ['github.com/o/r']);
  });
});

describe('isGitHubRepo', () => {
  it('accepts a github.com remote', async () => {
    assert.equal(await isGitHubRepo(repo('git@github.com:o/r.git'), realExec, noGhConfig()), true);
  });

  it('accepts a quoted HTTPS remote URL', async () => {
    const root = repo();
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = "https://github.com/o/r.git"\n', { flag: 'a' });
    assert.equal(await isGitHubRepo(root, realExec, noGhConfig()), true);
  });

  it('rejects a remote on another host', async () => {
    assert.equal(await isGitHubRepo(repo('git@gitlab.com:o/r.git'), realExec, noGhConfig()), false);
  });

  it('rejects a GitHub remote that names no repository', async () => {
    assert.equal(await isGitHubRepo(repo('https://github.com/owner'), realExec, noGhConfig()), false);
  });

  it('accepts a GitHub push URL when the fetch URL names no repository', async () => {
    const root = repo('https://github.com/owner');
    git(root, 'remote', 'set-url', '--push', 'r0', 'https://github.com/o/r.git');
    assert.deepEqual(await detectRepo(root, realExec, noGhConfig()), ['github.com/o/r']);
  });

  it('rejects a repository without remotes', async () => {
    assert.equal(await isGitHubRepo(repo(), realExec, noGhConfig()), false);
  });

  it('applies url.insteadOf rewrites to GitHub', async () => {
    const root = repo('work:o/r.git');
    git(root, 'config', 'url.git@github.com:.insteadOf', 'work:');
    assert.equal(await isGitHubRepo(root, realExec, noGhConfig()), true);
  });

  it('applies url.insteadOf rewrites away from GitHub', async () => {
    const root = repo('https://github.com/o/r.git');
    git(root, 'config', 'url.https://gitlab.com/.insteadOf', 'https://github.com/');
    assert.equal(await isGitHubRepo(root, realExec, noGhConfig()), false);
  });

  it('resolves an SSH host alias with ssh -G, as gh does', async () => {
    const root = repo('git@gh-work:o/r.git');
    assert.equal(await isGitHubRepo(root, withSshAliases({ 'gh-work': 'github.com' }), noGhConfig()), true);
    assert.equal(await isGitHubRepo(root, withSshAliases({}), noGhConfig()), false);
  });

  it('does not run ssh for an HTTPS remote', async () => {
    const log: string[] = [];
    await isGitHubRepo(repo('https://github.com/o/r.git'), withSshAliases({}, log), noGhConfig());
    assert.ok(!log.some((l) => l.startsWith('ssh')));
  });

  it('accepts a remote on a host gh is logged in to', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'hosts.yml'), 'ghe.example.com:\n    user: me\n');
    assert.equal(await isGitHubRepo(repo('https://ghe.example.com/o/r'), realExec, { GH_CONFIG_DIR: dir }), true);
  });

  it('treats GH_HOST as an override, not an addition', async () => {
    const env = { ...noGhConfig(), GH_HOST: 'GHE.example.com' };
    assert.equal(await isGitHubRepo(repo('https://ghe.example.com/o/r'), realExec, env), true);
    assert.equal(await isGitHubRepo(repo('git@github.com:o/r.git'), realExec, env), false);
  });

  it('rejects a directory outside a repository', async () => {
    assert.equal(await isGitHubRepo(tmp(), realExec, noGhConfig()), false);
  });
});

describe('ssh -G host handling', () => {
  /** Answers `git remote -v` with `url` as the fetch and push URL of `origin`, and `ssh -G` with an alias to github.com. */
  function stubExec(url: string, calls: string[][]): Exec {
    return async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git') return { code: 0, stdout: `origin\t${url} (fetch)\norigin\t${url} (push)\n`, stderr: '' };
      if (command === 'ssh') return { code: 0, stdout: 'user git\nhostname github.com\nport 22\n', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    };
  }

  it('passes the host to ssh after --', async () => {
    const calls: string[][] = [];
    assert.deepEqual(await detectRepo(tmp(), stubExec('git@gh-work:o/r.git', calls), noGhConfig()), ['github.com/o/r']);
    assert.deepEqual(
      calls.filter(([c]) => c === 'ssh'),
      [['ssh', '-G', '--', 'gh-work']],
    );
  });

  for (const [name, url] of [
    ['an option-like host', 'git@-oProxyCommand=x:o/r.git'],
    ['a host with a space', 'git@a b:o/r.git'],
    ['a host with a newline', 'git@a\nb:o/r.git'],
    ['a host with a percent-encoded space', 'ssh://git@a%20b/o/r.git'],
    ['a host with a percent-encoded newline', 'ssh://git@a%0ab/o/r.git'],
    ['a host with a shell metacharacter', 'ssh://git@a$b/o/r.git'],
  ] as const) {
    it(`does not run ssh for ${name}, nor translate it to github.com`, async () => {
      const calls: string[][] = [];
      assert.deepEqual(await detectRepo(tmp(), stubExec(url, calls), noGhConfig()), []);
      assert.deepEqual(
        calls.filter(([c]) => c === 'ssh'),
        [],
      );
    });
  }

  // WHATWG URL parsing drops tab, LF and CR anywhere in the input; git prints them as written.
  for (const [name, url] of [
    ['a literal tab in an ssh:// host', 'ssh://git@foo\tbar/o/r.git'],
    ['a literal tab in an scp-like host', 'git@foo\tbar:o/r.git'],
    ['a literal CR in an ssh:// host', 'ssh://git@foo\rbar/o/r.git'],
    ['a literal CR in an scp-like host', 'git@foo\rbar:o/r.git'],
  ] as const) {
    it(`checks the host as written, not as URL parsing leaves it, for ${name}`, async () => {
      const calls: string[][] = [];
      assert.deepEqual(await detectRepo(tmp(), stubExec(url, calls), noGhConfig()), [], 'resolved through the foobar alias');
      assert.deepEqual(
        calls.filter(([c]) => c === 'ssh'),
        [],
        'ran ssh for the stripped host',
      );
      const known = { ...noGhConfig(), GH_HOST: 'foobar' };
      assert.deepEqual(await detectRepo(tmp(), stubExec(url, []), known), [], 'matched the stripped host foobar');
    });
  }

  // git prints a URL as configured, so a control character at either edge reaches `git remote -v` output.
  for (const [name, url] of [
    ['a leading tab on an ssh:// URL', '\tssh://git@github.com/o/r.git'],
    ['a trailing tab on an scp-like URL', 'git@github.com:o/r.git\t'],
    ['a leading vertical tab on an scp-like URL', '\vgit@github.com:o/r.git'],
    ['a trailing CR on an ssh:// URL', 'ssh://git@github.com/o/r.git\r'],
  ] as const) {
    it(`names no repository and runs no ssh for ${name}`, async () => {
      const calls: string[][] = [];
      assert.deepEqual(await detectRepo(tmp(), stubExec(url, calls), noGhConfig()), [], 'resolved a URL with an edge control');
      assert.deepEqual(
        calls.filter(([c]) => c === 'ssh'),
        [],
        'ran ssh for a URL with an edge control',
      );
    });
  }

  it('accepts a URL with surrounding spaces', async () => {
    const calls: string[][] = [];
    assert.deepEqual(await detectRepo(tmp(), stubExec('  git@github.com:o/r.git  ', calls), noGhConfig()), ['github.com/o/r']);
  });

  it('matches an option-like host as given, without ssh', async () => {
    const calls: string[][] = [];
    const env = { ...noGhConfig(), GH_HOST: '-oProxyCommand=x' };
    assert.deepEqual(await detectRepo(tmp(), stubExec('git@-oProxyCommand=x:o/r.git', calls), env), ['-oproxycommand=x/o/r']);
    assert.deepEqual(
      calls.filter(([c]) => c === 'ssh'),
      [],
    );
  });
});

describe('detectRepo abort', () => {
  const remotesV = 'a\tgit@alias-a:o/a.git (fetch)\nb\tgit@alias-b:o/b.git (fetch)\n';

  it('starts no further ssh -G once the signal aborts during the first', async () => {
    const controller = new AbortController();
    const calls: string[][] = [];
    const exec: Exec = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git') return { code: 0, stdout: remotesV, stderr: '' };
      if (calls.filter(([c]) => c === 'ssh').length === 1) {
        controller.abort();
        await new Promise((r) => setImmediate(r));
        return { code: 255, stdout: '', stderr: 'aborted' };
      }
      return { code: 0, stdout: 'hostname github.com\n', stderr: '' };
    };
    await detectRepo(tmp(), exec, noGhConfig(), controller.signal);
    assert.deepEqual(
      calls.filter(([c]) => c === 'ssh'),
      [['ssh', '-G', '--', 'alias-a']],
    );
  });

  it('returns no repository when the signal aborts during the last ssh -G of a known host', async () => {
    const controller = new AbortController();
    const exec: Exec = async (command) => {
      if (command === 'git') return { code: 0, stdout: 'origin\tgit@github.com:o/r.git (fetch)\n', stderr: '' };
      controller.abort();
      await new Promise((r) => setImmediate(r));
      return { code: 255, stdout: '', stderr: 'aborted' };
    };
    assert.deepEqual(await detectRepo(tmp(), exec, noGhConfig(), controller.signal), []);
  });

  it('runs no process when the signal is already aborted', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (command, args) => {
      calls.push([command, ...args]);
      return { code: 0, stdout: command === 'git' ? remotesV : 'hostname github.com\n', stderr: '' };
    };
    const repos = await detectRepo(tmp(), exec, noGhConfig(), AbortSignal.abort());
    assert.deepEqual(calls, []);
    assert.deepEqual(repos, []);
  });
});

describe('readHead', () => {
  it('returns the ref and a stamp that changes on every checkout', async () => {
    const root = repo();
    const a = await readHead(join(root, '.git'));
    assert.equal(a?.ref, 'ref: refs/heads/main');
    git(root, 'symbolic-ref', 'HEAD', 'refs/heads/feature');
    git(root, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    const b = await readHead(join(root, '.git'));
    assert.equal(b?.ref, a?.ref);
    assert.notEqual(b?.stamp, a?.stamp);
  });

  it('returns undefined when HEAD is unreadable', async () => {
    assert.equal(await readHead(tmp()), undefined);
  });
});
