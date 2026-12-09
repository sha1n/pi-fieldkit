import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { ExecResult } from '@earendil-works/pi-coding-agent';
import { fakePi, type EventName } from './helpers/fake-pi.ts';
import { THEMED_STATUS, type ThemedStatus } from '../lib/themed-status.ts';

// pi provides @earendil-works/pi-tui at runtime; tests run without pi installed.
const PI_TUI_STUB =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const getCapabilities = () => ({ hyperlinks: false });\n' + 'export const parseColor = (value) => ({ parsed: value });\n',
  );
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-tui') return { url: PI_TUI_STUB, shortCircuit: true };
    return next(specifier, context);
  },
});
const { createPrStatus } = await import('../extensions/pr-status/index.ts');

const STALE = 'This extension ctx is stale after session replacement or reload.';
const PR_JSON = JSON.stringify({
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  state: 'OPEN',
  isDraft: false,
  reviewDecision: 'APPROVED',
  mergeable: 'MERGEABLE',
  statusCheckRollup: [],
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'pr-status-index-'));
  tempDirs.push(d);
  return d;
}

// Neither gh's nor git's user configuration may decide which hosts count as GitHub in these tests.
process.env.GH_CONFIG_DIR = tempDir();
delete process.env.GH_HOST;
process.env.GIT_CONFIG_GLOBAL = join(tempDir(), 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

/** Creates a git checkout whose `origin` points at `url`; `url` null creates a plain directory outside any repository. */
function makeRepo(url: string | null = 'git@github.com:o/r.git') {
  const cwd = tempDir();
  if (url !== null) {
    git(cwd, 'init', '-q', '-b', 'main');
    git(cwd, 'remote', 'add', 'origin', url);
  }
  return {
    cwd,
    checkout: (name: string) => git(cwd, 'symbolic-ref', 'HEAD', `refs/heads/${name}`),
  };
}

type ExecCall = { command: string; args: string[]; options: { signal?: AbortSignal; maxBuffer?: number; timeout?: number } };

// gh calls wait on a deferred the test settles; every other command (git, ssh) runs for real.
// When set, `ssh -G` answers through this function instead of running ssh.
let sshAnswer: ((host: string) => Promise<ExecResult>) | undefined;

function harness(repo = makeRepo(), appearance: 'dark' | 'light' = 'dark') {
  const { cwd } = repo;
  const execs: ReturnType<typeof deferred<ExecResult>>[] = [];
  const calls: ExecCall[] = [];
  const real = { running: 0 };
  const themed: [string, ThemedStatus][] = [];
  const { pi, emitPartial } = fakePi({
    events: {
      emit: (channel: string, data: unknown) => void themed.push([channel, data as ThemedStatus]),
      on: () => () => {},
    },
    exec(command: string, args: string[], options: ExecCall['options'] & { cwd?: string }) {
      calls.push({ command, args, options });
      if (command === 'ssh' && sshAnswer) return sshAnswer(args.at(-1) ?? '');
      if (command !== 'gh') {
        real.running++;
        return new Promise<ExecResult>((resolve) =>
          execFile(command, args, { cwd: options?.cwd }, (err, stdout, stderr) => {
            real.running--;
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, killed: false, truncated: false });
          }),
        );
      }
      const d = deferred<ExecResult>();
      execs.push(d);
      return d.promise;
    },
  });

  let stale = false;
  const accessesAfterEnd: string[] = [];
  let ended = false;
  const statuses: [string, string | undefined][] = [];
  const ui = {
    setStatus(key: string, text: string | undefined) {
      statuses.push([key, text]);
    },
    theme: {
      appearance,
      fg: (color: string, text: string) => `[${color}]${text}`,
      style: (text: string, { fg }: { fg: { parsed: string } }) => `[${fg.parsed}]${text}`,
    },
  };
  const guard = <T extends object>(target: T, path: string): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        if (ended) accessesAfterEnd.push(`${path}.${String(prop)}`);
        if (stale) throw new Error(STALE);
        const value = Reflect.get(t, prop, receiver);
        return value && typeof value === 'object' ? guard(value, `${path}.${String(prop)}`) : value;
      },
    });
  const ctx = guard({ hasUI: true, cwd, ui }, 'ctx');
  const extension = createPrStatus(pi);

  async function emit(name: EventName) {
    // The extension's handlers ignore every event payload, so an empty one stands in for each.
    await emitPartial(name, {}, ctx);
  }

  return {
    pi,
    ctx,
    repo,
    execs,
    calls,
    real,
    statuses,
    themed,
    accessesAfterEnd,
    emit,
    // A regression that spawns an unexpected gh leaves the extension waiting on it; fail instead of hanging.
    idle: async () => {
      let done = false;
      void extension.whenIdle().then(() => (done = true));
      await until(() => done);
    },
    endSession: async () => {
      await emit('session_shutdown');
      ended = true;
    },
    invalidate: () => {
      ended = true;
      stale = true;
    },
  };
}

const settle = () => new Promise((r) => setImmediate(r));

// gh is spawned only after real I/O; the wall clock bounds the wait because the tests mock Date.
async function until(condition: () => boolean) {
  const deadline = performance.now() + 5000;
  while (!condition() && performance.now() < deadline) await settle();
  assert.ok(condition(), 'condition not met');
}

describe('pr-status refresh across session end', () => {
  let rejections: unknown[];
  let live: ReturnType<typeof harness>[];
  const onRejection = (reason: unknown) => rejections.push(reason);

  beforeEach(() => {
    rejections = [];
    live = [];
    process.on('unhandledRejection', onRejection);
  });
  afterEach(async () => {
    // session_shutdown stops the poll timer, which would otherwise keep the test process alive.
    for (const h of live) await h.emit('session_shutdown');
    process.off('unhandledRejection', onRejection);
  });

  async function started(repo = makeRepo(), appearance: 'dark' | 'light' = 'dark') {
    const h = harness(repo, appearance);
    live.push(h);
    await h.emit('session_start');
    await until(() => h.execs.length === 1);
    return h;
  }

  describe('while the session is live', () => {
    it('shows the PR badge when gh succeeds', async () => {
      const h = await started();
      h.execs[0].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false });
      await h.idle();
      assert.equal(h.statuses.length, 1);
      assert.equal(h.statuses[0][0], 'where:pr-status');
      assert.match(h.statuses[0][1] ?? '', /#7/);
      await h.endSession();
    });

    it('publishes a builder that draws the badge in whichever theme the footer renders with', async () => {
      const h = await started();
      h.execs[0].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false });
      await h.idle();
      assert.equal(h.themed.length, 1);
      const [channel, status] = h.themed[0];
      assert.equal(channel, THEMED_STATUS);
      assert.equal(status.key, 'where:pr-status');
      assert.equal(status.text, h.statuses[0][1]);
      await h.endSession();
      h.invalidate();
      const next = {
        appearance: 'light',
        fg: (color: string, text: string) => `<${color}>${text}`,
        style: (text: string, { fg }: { fg: { parsed: string } }) => `<${fg.parsed}>${text}`,
      };
      assert.match(status.build(next as unknown as Parameters<ThemedStatus['build']>[0]), /^<success>● PR #7/);
    });

    it("draws a merged PR in GitHub's merged purple for the theme's appearance", async () => {
      const merged = JSON.stringify({ ...JSON.parse(PR_JSON), state: 'MERGED' });
      for (const [appearance, purple] of [
        ['dark', '#a371f7'],
        ['light', '#8250df'],
      ] as const) {
        const h = await started(makeRepo(), appearance);
        h.execs[0].resolve({ code: 0, stdout: merged, stderr: '', killed: false, truncated: false });
        await h.idle();
        assert.match(h.statuses[0][1] ?? '', new RegExp(`^\\[${purple}\\]◆ PR #7`), appearance);
        await h.endSession();
      }
    });

    async function withLinkingTerminal(run: () => Promise<void>) {
      const saved = { TERM: process.env.TERM, PI_HYPERLINKS: process.env.PI_HYPERLINKS, isTTY: process.stdout.isTTY };
      process.env.TERM = 'xterm-256color';
      delete process.env.PI_HYPERLINKS;
      process.stdout.isTTY = true;
      try {
        await run();
      } finally {
        for (const key of ['TERM', 'PI_HYPERLINKS'] as const) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
        process.stdout.isTTY = saved.isTTY;
      }
    }

    it('links the badge to the PR where pi-tui does not detect hyperlink support', async () => {
      await withLinkingTerminal(async () => {
        const h = await started();
        h.execs[0].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false });
        await h.idle();
        assert.deepEqual(h.statuses, [['where:pr-status', '\x1b]8;;https://github.com/o/r/pull/7\x1b\\[success]● PR #7\x1b]8;;\x1b\\']]);
        await h.endSession();
      });
    });

    it('draws the badge without a link when gh reports a URL that is not https or has control characters', async () => {
      await withLinkingTerminal(async () => {
        for (const url of [
          'http://github.com/o/r/pull/7',
          'javascript:alert(1)',
          'https://github.com/o/r/pull/7\x1b]8;;https://evil\x07',
        ]) {
          const h = await started();
          h.execs[0].resolve({
            code: 0,
            stdout: JSON.stringify({ ...JSON.parse(PR_JSON), url }),
            stderr: '',
            killed: false,
            truncated: false,
          });
          await h.idle();
          assert.deepEqual(h.statuses, [['where:pr-status', '[success]● PR #7']], JSON.stringify(url));
          await h.endSession();
        }
      });
    });

    /** The badge for gh's `url`, with the ssh hosts looked up before gh ran (detection) and after (link check). */
    async function badgeAndLookups(url: string, repo = makeRepo()) {
      const h = await started(repo);
      const sshHosts = () => h.calls.filter((c) => c.command === 'ssh').map((c) => c.args.at(-1));
      const detection = sshHosts();
      h.execs[0].resolve({ code: 0, stdout: JSON.stringify({ ...JSON.parse(PR_JSON), url }), stderr: '', killed: false, truncated: false });
      await h.idle();
      const statuses = h.statuses;
      const afterDetection = sshHosts().slice(detection.length);
      await h.endSession();
      return { statuses, detection, afterDetection };
    }
    async function badgeFor(url: string, repo = makeRepo()) {
      return (await badgeAndLookups(url, repo)).statuses;
    }
    const linked = (url: string) => [['where:pr-status', `\x1b]8;;${url}\x1b\\[success]● PR #7\x1b]8;;\x1b\\`]];
    const unlinked = [['where:pr-status', '[success]● PR #7']];

    it("draws the badge without a link when gh's URL is not the queried host's page for this repository's PR", async () => {
      await withLinkingTerminal(async () => {
        const wronglyLinked: string[] = [];
        for (const url of [
          'https://evil.example/o/r/pull/7',
          'https://github.com@evil.example/o/r/pull/7',
          'https://github.com.evil.example/o/r/pull/7',
          'https://evil.example\\@github.com/o/r/pull/7',
          'https://user@github.com/o/r/pull/7',
          'https://github.com:8443/o/r/pull/7',
          'https://github.com:443/o/r/pull/7',
          'https://www.github.com/o/r/pull/7',
          'https://github.com./o/r/pull/7',
          'https://github.com/o/other/pull/7',
          'https://github.com/evil/r/pull/7',
          'https://github.com/o/r.git/pull/7',
          'https://github.com/o/r/pull/8',
          'https://github.com/o/r/pull/07',
          'https://github.com/o/r/issues/7',
          'https://github.com/o%2Fr/pull/7',
          'https://github.com/o/r%2Fpull%2F7',
          'https://github.com/o/r/pull/7/files',
          'https://github.com/o/r/pull/7/',
          'https://github.com/o/r/pull/7?x=1',
          'https://github.com/o/r/pull/7#x',
          'https://github.com/x/../o/r/pull/7',
          'https://github.com/o/r/pull/7 ',
        ]) {
          const statuses = await badgeFor(url);
          if (JSON.stringify(statuses) !== JSON.stringify(unlinked)) wronglyLinked.push(url);
        }
        assert.deepEqual(wronglyLinked, []);
      });
    });

    it('links the badge when the owner and repository differ from the remote only in case', async () => {
      await withLinkingTerminal(async () => {
        assert.deepEqual(await badgeFor('https://github.com/O/R/pull/7'), linked('https://github.com/O/R/pull/7'));
      });
    });

    it("links the badge to the PR of any remote's repository, not only the first remote's", async () => {
      await withLinkingTerminal(async () => {
        const repo = makeRepo('git@github.com:me/r.git');
        git(repo.cwd, 'remote', 'add', 'upstream', 'git@github.com:o/r.git');
        assert.deepEqual(await badgeFor('https://github.com/o/r/pull/7', repo), linked('https://github.com/o/r/pull/7'));
      });
    });

    it("links the badge only on the configured enterprise host's origin when gh resolves against it", async () => {
      await withLinkingTerminal(async () => {
        process.env.GH_HOST = 'ghe.example.com';
        try {
          const url = 'https://ghe.example.com/o/r/pull/7';
          assert.deepEqual(await badgeFor(url, makeRepo('https://ghe.example.com/o/r.git')), linked(url));
          assert.deepEqual(await badgeFor('https://github.com/o/r/pull/7', makeRepo('https://ghe.example.com/o/r.git')), unlinked);
        } finally {
          delete process.env.GH_HOST;
        }
      });
    });

    /**
     * Runs `run` with gh logged in to github.com and ghe.example, and `ssh -G` answering from `aliases` as an
     * ~/.ssh/config Host entry would, or through `aliases` when it is a function.
     */
    async function withHosts(aliases: Record<string, string> | ((host: string) => Promise<ExecResult>), run: () => Promise<void>) {
      const hostsYml = join(process.env.GH_CONFIG_DIR!, 'hosts.yml');
      writeFileSync(hostsYml, 'github.com:\n    user: me\nghe.example:\n    user: me\n');
      sshAnswer =
        typeof aliases === 'function'
          ? aliases
          : async (host) => {
              const stdout = `user git\nhostname ${aliases[host] ?? host}\nport 22\n`;
              return { code: 0, stdout, stderr: '', killed: false, truncated: false };
            };
      try {
        await withLinkingTerminal(run);
      } finally {
        sshAnswer = undefined;
        rmSync(hostsYml, { force: true });
      }
    }

    it('checks the PR link without starting ssh, and leaves a PR of a distinct alias detection never resolved unlinked', async () => {
      await withHosts({ 'gh-up': 'github.com' }, async () => {
        const repo = () => {
          const r = makeRepo('git@github.com:me/r.git');
          git(r.cwd, 'remote', 'add', 'upstream', 'git@gh-up:o/r.git');
          return r;
        };
        const own = await badgeAndLookups('https://github.com/me/r/pull/7', repo());
        assert.deepEqual(own.statuses, linked('https://github.com/me/r/pull/7'));
        assert.deepEqual(own.detection, ['github.com']);
        assert.deepEqual(own.afterDetection, [], 'ssh ran to check the link');

        const upstream = await badgeAndLookups('https://github.com/o/r/pull/7', repo());
        assert.deepEqual(upstream.afterDetection, [], 'ssh ran to check the link');
        assert.deepEqual(upstream.statuses, unlinked);
      });
    });

    it('links the PR of a second remote with the same SSH host as the first, looking that host up once', async () => {
      await withHosts({}, async () => {
        const repo = makeRepo('git@github.com:me/r.git');
        git(repo.cwd, 'remote', 'add', 'upstream', 'git@github.com:o/r.git');
        const fork = await badgeAndLookups('https://github.com/o/r/pull/7', repo);
        assert.deepEqual(fork.statuses, linked('https://github.com/o/r/pull/7'));
        assert.deepEqual([...fork.detection, ...fork.afterDetection], ['github.com']);
      });
    });

    for (const [failure, answer] of [
      ['exits nonzero', async () => ({ code: 255, stdout: '', stderr: 'ssh: error', killed: false, truncated: false })],
      ['is killed at its timeout', async () => ({ code: 1, stdout: '', stderr: '', killed: true, truncated: false })],
      ['fails to run', async () => Promise.reject(new Error('spawn ssh ENOENT'))],
      ['prints no hostname line', async () => ({ code: 0, stdout: 'user git\nport 22\n', stderr: '', killed: false, truncated: false })],
    ] as [string, () => Promise<ExecResult>][]) {
      it(`links no PR on an SSH remote's host as written when its ssh -G ${failure}`, async () => {
        await withHosts(answer, async () => {
          const repo = () => {
            const r = makeRepo('git@github.com:o/r.git');
            // Keeps the checkout eligible whether or not a failed lookup still counts for eligibility.
            git(r.cwd, 'remote', 'add', 'z', 'https://github.com/me/x.git');
            return r;
          };
          const viaAlias = await badgeAndLookups('https://github.com/o/r/pull/7', repo());
          assert.deepEqual(viaAlias.detection, ['github.com']);
          assert.deepEqual(viaAlias.statuses, unlinked);
          assert.deepEqual(viaAlias.afterDetection, []);
          // A remote whose host is used as written authorizes its PR without any lookup.
          assert.deepEqual(await badgeFor('https://github.com/me/x/pull/7', repo()), linked('https://github.com/me/x/pull/7'));
        });
      });
    }

    it('links the badge only on the host of the remote that names the repository, among several known hosts', async () => {
      await withHosts({}, async () => {
        assert.deepEqual(await badgeFor('https://ghe.example/o/r/pull/7'), unlinked);
        assert.deepEqual(await badgeFor('https://github.com/o/r/pull/7'), linked('https://github.com/o/r/pull/7'));
      });
    });

    it('links the badge only on the host an SSH alias remote resolves to', async () => {
      await withHosts({ 'ghe-alias': 'ghe.example' }, async () => {
        const repo = () => makeRepo('git@ghe-alias:o/r.git');
        assert.deepEqual(await badgeFor('https://ghe.example/o/r/pull/7', repo()), linked('https://ghe.example/o/r/pull/7'));
        assert.deepEqual(await badgeFor('https://github.com/o/r/pull/7', repo()), unlinked);
        assert.deepEqual(await badgeFor('https://ghe-alias/o/r/pull/7', repo()), unlinked);
      });
    });

    it('links no PR of an SSH alias remote that the ssh lookup budget left unresolved', async () => {
      const aliases: Record<string, string> = { 'zz-alias': 'github.com' };
      for (let i = 0; i < 8; i++) aliases[`alias-${i}`] = 'elsewhere.example';
      await withHosts(aliases, async () => {
        const repo = () => {
          const r = makeRepo('git@alias-0:x/y0.git');
          for (let i = 1; i < 8; i++) git(r.cwd, 'remote', 'add', `r${i}`, `git@alias-${i}:x/y${i}.git`);
          git(r.cwd, 'remote', 'add', 's', 'git@zz-alias:o/r.git');
          git(r.cwd, 'remote', 'add', 't', 'https://github.com/me/x.git');
          return r;
        };
        assert.deepEqual(await badgeFor('https://github.com/me/x/pull/7', repo()), linked('https://github.com/me/x/pull/7'));
        assert.deepEqual(await badgeFor('https://github.com/o/r/pull/7', repo()), unlinked);
      });
    });

    // The remote and the URL side each refuse the dot segment (test/pr-status-dot-segment-identity.test.ts); this
    // checks the badge end to end.
    it('links no PR page whose repository is a dot segment, though a remote names that repository once .git is removed', async () => {
      await withHosts({}, async () => {
        const wronglyLinked: string[] = [];
        for (const [remote, url] of [
          ['https://github.com/o/..git', 'https://github.com/o/./pull/7'],
          ['https://github.com/o/...git', 'https://github.com/o/../pull/7'],
          ['git@github.com:o/..git', 'https://github.com/o/./pull/7'],
          ['git@github.com:o/...git', 'https://github.com/o/../pull/7'],
        ]) {
          const repo = makeRepo(remote);
          // Keeps the checkout eligible once the dot-segment remote names no repository.
          git(repo.cwd, 'remote', 'add', 'z', 'https://github.com/me/x.git');
          const statuses = await badgeFor(url, repo);
          if (JSON.stringify(statuses) !== JSON.stringify(unlinked)) wronglyLinked.push(`${remote} -> ${url}`);
        }
        assert.deepEqual(wronglyLinked, []);
      });
    });

    it('refreshes for a new session that starts while a refresh is in flight', async () => {
      const h = await started();
      await h.emit('session_shutdown');
      await h.emit('session_start');
      h.execs[0].resolve({ code: 1, stdout: '', stderr: '', killed: false, truncated: false });
      await until(() => h.execs.length === 2);
      h.execs[1].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false });
      await h.idle();
      assert.match(h.statuses.at(-1)?.[1] ?? '', /#7/);
      await h.endSession();
    });

    it('spawns no further gh for branch changes seen during an in-flight refresh', async () => {
      const h = await started();
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      await h.emit('agent_settled');
      h.execs[0].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false });
      await h.idle();
      assert.equal(h.execs.length, 1);
      assert.ok(!h.statuses.some(([, text]) => /#7/.test(text ?? '')));
      await h.endSession();
    });

    it('clears the status when gh exits nonzero', async () => {
      const h = await started();
      h.execs[0].resolve({ code: 1, stdout: '', stderr: 'no pull requests', killed: false, truncated: false });
      await h.idle();
      assert.deepEqual(h.statuses, [['where:pr-status', undefined]]);
      await h.endSession();
    });

    it('clears the status when gh fails to run', async () => {
      const h = await started();
      h.execs[0].reject(new Error('spawn gh ENOENT'));
      await h.idle();
      assert.deepEqual(h.statuses, [['where:pr-status', undefined]]);
      await h.endSession();
    });
  });

  describe('gh spawn budget', () => {
    const WINDOW = 60_000;
    const gh = (h: ReturnType<typeof harness>) => h.calls.filter((c) => c.command === 'gh').length;
    const ok = { code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false };

    beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 }));
    afterEach(() => mock.timers.reset());

    async function idleSession(repo: ReturnType<typeof makeRepo>) {
      const h = harness(repo);
      live.push(h);
      await h.emit('session_start');
      await h.idle();
      for (let i = 0; i < 3; i++) await h.emit('agent_settled');
      await h.idle();
      mock.timers.tick(10 * WINDOW);
      await h.idle();
      return h;
    }

    it('spawns no gh outside a git repository', async () => {
      const h = await idleSession(makeRepo(null));
      assert.equal(gh(h), 0);
      assert.deepEqual(h.statuses, []);
    });

    it('spawns no gh in a repository without a GitHub remote', async () => {
      const h = await idleSession(makeRepo('git@gitlab.com:o/r.git'));
      assert.equal(gh(h), 0);
      assert.deepEqual(h.statuses, []);
    });

    it('spawns at most one gh per freshness window on a branch', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await h.idle();
      for (let i = 0; i < 3; i++) await h.emit('agent_settled');
      await h.idle();
      mock.timers.tick(WINDOW - 1);
      await h.idle();
      assert.equal(gh(h), 1);
      mock.timers.tick(1);
      await until(() => gh(h) === 2);
      h.execs[1].resolve(ok);
      await h.idle();
      assert.equal(gh(h), 2);
    });

    it('refreshes on a branch change and reuses a fresh result on return', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await h.idle();
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      await until(() => gh(h) === 2);
      h.execs[1].resolve({ code: 1, stdout: '', stderr: 'no pull requests', killed: false, truncated: false });
      await until(() => h.statuses.length === 2);
      assert.equal(h.statuses[1][1], undefined);
      h.repo.checkout('main');
      await h.emit('agent_settled');
      await until(() => h.statuses.length === 3);
      assert.match(h.statuses[2][1] ?? '', /#7/);
      assert.equal(gh(h), 2);
    });

    it('publishes the badge only when it changes', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await h.idle();
      mock.timers.tick(WINDOW);
      await until(() => gh(h) === 2);
      h.execs[1].resolve(ok);
      await h.idle();
      assert.equal(h.statuses.length, 1);
    });

    // gh reads HEAD at an unknown moment while it runs, so a switch during the call may mean it queried either branch.
    it('charges both branches when HEAD changes while gh runs', async () => {
      const h = await started();
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      h.execs[0].resolve(ok);
      await h.idle();
      assert.equal(gh(h), 1);
      h.repo.checkout('main');
      await h.emit('agent_settled');
      await h.idle();
      assert.equal(gh(h), 1);
      assert.ok(!h.statuses.some(([, text]) => /#7/.test(text ?? '')), 'an unattributable result must not be shown');
      mock.timers.tick(WINDOW);
      await until(() => gh(h) === 2);
      h.execs[1].resolve(ok);
      await until(() => /#7/.test(h.statuses.at(-1)?.[1] ?? ''));
    });

    it('expires a cached badge a window after its fetch, even when its branch is charged again', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await until(() => h.statuses.length === 1);
      mock.timers.tick(WINDOW - 1);
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      await until(() => gh(h) === 2);
      mock.timers.tick(2);
      h.repo.checkout('main');
      h.execs[1].resolve(ok);
      await h.idle();
      assert.equal(h.statuses.at(-1)?.[1], undefined);
      mock.timers.tick(2 * WINDOW - (WINDOW + 1));
      await h.idle();
      assert.equal(gh(h), 2);
      assert.equal(h.statuses.at(-1)?.[1], undefined);
    });

    it('clears a cached badge when it expires, before its branch may be fetched again', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await until(() => h.statuses.length === 1);
      mock.timers.tick(WINDOW - 3);
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      await until(() => gh(h) === 2);
      mock.timers.tick(2);
      h.repo.checkout('main');
      h.execs[1].resolve(ok);
      await h.idle();
      assert.match(h.statuses.at(-1)?.[1] ?? '', /#7/);
      mock.timers.tick(119_998 - (WINDOW - 1));
      await h.idle();
      assert.equal(h.statuses.at(-1)?.[1], undefined);
      assert.equal(gh(h), 2);
      mock.timers.tick(1);
      await until(() => gh(h) === 3);
      h.execs[2].resolve(ok);
      await h.idle();
    });

    it('does not show a result fetched across a switch away and back', async () => {
      const h = await started();
      h.repo.checkout('feature');
      h.repo.checkout('main');
      h.execs[0].resolve(ok);
      await h.idle();
      assert.ok(!h.statuses.some(([, text]) => /#7/.test(text ?? '')));
      assert.equal(gh(h), 1);
    });

    it('detects the repository once per session', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await h.idle();
      h.repo.checkout('feature');
      await h.emit('agent_settled');
      await until(() => gh(h) === 2);
      h.execs[1].resolve(ok);
      await h.idle();
      mock.timers.tick(WINDOW);
      await until(() => gh(h) === 3);
      h.execs[2].resolve(ok);
      await h.idle();
      assert.equal(h.calls.filter((c) => c.command === 'git').length, 1);
    });

    it('caps gh output and aborts an in-flight gh on shutdown', async () => {
      const h = await started();
      const { signal, maxBuffer, timeout } = h.calls.find((c) => c.command === 'gh')!.options;
      assert.ok(typeof maxBuffer === 'number' && maxBuffer > 0 && maxBuffer <= 1024 * 1024);
      assert.equal(timeout, 10_000, 'gh timeout');
      assert.equal(signal?.aborted, false);
      await h.endSession();
      assert.equal(signal?.aborted, true);
    });

    it('caps git and ssh output and aborts them with the session', async () => {
      const h = await started();
      const sessionSignal = h.calls.find((c) => c.command === 'gh')!.options.signal;
      const others = h.calls.filter((c) => c.command !== 'gh');
      assert.ok(
        others.some((c) => c.command === 'git'),
        'no git exec',
      );
      assert.ok(
        others.some((c) => c.command === 'ssh'),
        'no ssh exec',
      );
      for (const { command, args, options } of others) {
        const { signal, maxBuffer, timeout } = options ?? {};
        const what = [command, ...args].join(' ');
        assert.ok(typeof maxBuffer === 'number' && maxBuffer > 0 && maxBuffer <= 1024 * 1024, `${what}: maxBuffer ${maxBuffer}`);
        // The first run, git remote -v, gets the full per-run timeout; a later run may get less of the detection deadline.
        if (command === 'git') assert.equal(timeout, 5_000, `${what}: timeout`);
        else assert.ok(typeof timeout === 'number' && timeout > 0 && timeout <= 5_000, `${what}: timeout ${timeout}`);
        assert.equal(signal, sessionSignal, `${what}: not the session's abort signal`);
      }
      assert.equal(sessionSignal?.aborted, false);
      await h.endSession();
      assert.equal(sessionSignal?.aborted, true);
    });

    it('stops polling after shutdown', async () => {
      const h = await started();
      h.execs[0].resolve(ok);
      await h.idle();
      await h.endSession();
      mock.timers.tick(10 * WINDOW);
      await h.idle();
      assert.equal(gh(h), 1);
    });
  });

  const outcomes: [string, (h: ReturnType<typeof harness>) => void][] = [
    ['gh succeeds', (h) => h.execs[0].resolve({ code: 0, stdout: PR_JSON, stderr: '', killed: false, truncated: false })],
    ['gh exits nonzero', (h) => h.execs[0].resolve({ code: 1, stdout: '', stderr: '', killed: false, truncated: false })],
    ['gh fails to run', (h) => h.execs[0].reject(new Error('spawn gh ENOENT'))],
  ];

  for (const [outcome, finish] of outcomes) {
    describe(`when ${outcome} after the session ended`, () => {
      it('does not touch ctx after session_shutdown', async () => {
        const h = await started();
        await h.endSession();
        finish(h);
        await h.idle();
        assert.deepEqual(h.accessesAfterEnd, []);
        assert.deepEqual(h.statuses, []);
        assert.deepEqual(rejections, []);
      });

      it('lets no rejection escape when ctx has gone stale', async () => {
        const h = await started();
        h.invalidate();
        finish(h);
        await h.idle();
        assert.deepEqual(rejections, []);
      });
    });
  }
});
