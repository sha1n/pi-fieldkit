import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it, mock } from 'node:test';
import * as repo from '../extensions/pr-status/repo.ts';
import type { Exec } from '../extensions/pr-status/repo.ts';
import { waitForUnderMockTimers } from './helpers/wait.ts';

const { detectRepo } = repo;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'pr-status-detect-budget-')));
  dirs.push(d);
  return d;
};
const noGhConfig = () => ({ GH_CONFIG_DIR: tmp() });

// One detection, from `git remote -v` to its result, ends within this deadline whatever its git and ssh runs do.
const DETECT_DEADLINE_MS = 10_000;
// One detection starts at most this many `ssh -G` runs.
const MAX_SSH_LOOKUPS = 8;

type Result = Awaited<ReturnType<Exec>>;
const remotesV = (urls: string[]) => urls.map((url, i) => `r${String(i).padStart(5, '0')}\t${url} (fetch)\n`).join('');
const aliases = (count: number) => Array.from({ length: count }, (_, i) => `git@alias-${i}:o/r${i}.git`);

/** Answers `git remote -v` with `urls` and `ssh -G` with `sshHostname(host)`; records every call. */
function stubExec(urls: string[], sshHostname: (host: string) => string, calls: string[][]): Exec {
  return async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git') return { code: 0, stdout: remotesV(urls), stderr: '' };
    if (command === 'ssh') return { code: 0, stdout: `user git\nhostname ${sshHostname(args.at(-1)!)}\nport 22\n`, stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
}
const sshCalls = (calls: string[][]) => calls.filter(([c]) => c === 'ssh');

describe('detection process budget', () => {
  it('exports the ssh lookup budget and the detection deadline', () => {
    assert.equal((repo as Record<string, unknown>).MAX_SSH_LOOKUPS, MAX_SSH_LOOKUPS);
    assert.equal((repo as Record<string, unknown>).DETECT_DEADLINE_MS, DETECT_DEADLINE_MS);
  });

  it('starts at most MAX_SSH_LOOKUPS ssh -G runs over thousands of distinct SSH remotes', async () => {
    const calls: string[][] = [];
    const repos = await detectRepo(
      tmp(),
      stubExec(aliases(2000), () => 'elsewhere.example', calls),
      noGhConfig(),
    );
    assert.deepEqual(repos, []);
    const ssh = sshCalls(calls).length;
    assert.ok(ssh >= 1 && ssh <= MAX_SSH_LOOKUPS, `${ssh} ssh -G runs`);
  });

  it('still matches a remote that needs no ssh after the ssh budget is spent', async () => {
    const calls: string[][] = [];
    const urls = [...aliases(2000), 'https://github.com/o/r.git'];
    assert.deepEqual(
      await detectRepo(
        tmp(),
        stubExec(urls, () => 'elsewhere.example', calls),
        noGhConfig(),
      ),
      ['github.com/o/r'],
    );
    assert.ok(sshCalls(calls).length <= MAX_SSH_LOOKUPS, `${sshCalls(calls).length} ssh -G runs`);
  });

  it('stops at the first remote of a known host, starting no further ssh -G', async () => {
    const calls: string[][] = [];
    const urls = ['git@github.com:o/r.git', ...aliases(50)];
    assert.deepEqual(
      await detectRepo(
        tmp(),
        stubExec(urls, (host) => host, calls),
        noGhConfig(),
      ),
      ['github.com/o/r'],
    );
    assert.deepEqual(sshCalls(calls), [['ssh', '-G', '--', 'github.com']]);
  });

  it('runs no ssh -G when the first remote is an HTTPS remote of a known host, and names only that remote', async () => {
    const calls: string[][] = [];
    const urls = ['https://github.com/o/r.git', ...aliases(50), 'https://github.com/o/s.git'];
    assert.deepEqual(
      await detectRepo(
        tmp(),
        stubExec(urls, () => 'github.com', calls),
        noGhConfig(),
      ),
      ['github.com/o/r'],
    );
    assert.deepEqual(sshCalls(calls), []);
  });
});

describe('detection deadline', () => {
  afterEach(() => mock.timers.reset());

  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  /** Starts a detection under mocked timers; `settled` reports its result once it resolves. */
  function start(exec: Exec) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const state: { settled: boolean; repos?: string[] } = { settled: false };
    void detectRepo(tmp(), exec, noGhConfig()).then((repos) => {
      state.settled = true;
      state.repos = repos;
    });
    return state;
  }

  it('resolves no repository at the deadline while git remote -v has not answered, and starts no ssh -G', async () => {
    const calls: string[][] = [];
    const state = start((command, args) => {
      calls.push([command, ...args]);
      return new Promise<Result>(() => {});
    });
    await waitForUnderMockTimers(() => calls.length === 1, 'git remote -v');
    mock.timers.tick(DETECT_DEADLINE_MS - 1);
    await flush();
    assert.equal(state.settled, false, 'resolved before the deadline');
    mock.timers.tick(1);
    await waitForUnderMockTimers(() => state.settled, 'the detection to resolve at its deadline');
    assert.deepEqual(state.repos, []);
    assert.deepEqual(sshCalls(calls), []);
  });

  it('resolves no repository at the deadline while an ssh -G has not answered, and starts no further one', async () => {
    const calls: string[][] = [];
    const state = start(async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git') return { code: 0, stdout: remotesV(aliases(3)), stderr: '' };
      return new Promise<Result>(() => {});
    });
    await waitForUnderMockTimers(() => sshCalls(calls).length === 1, 'the first ssh -G');
    mock.timers.tick(DETECT_DEADLINE_MS - 1);
    await flush();
    assert.equal(state.settled, false, 'resolved before the deadline');
    mock.timers.tick(1);
    await waitForUnderMockTimers(() => state.settled, 'the detection to resolve at its deadline');
    assert.deepEqual(state.repos, []);
    assert.equal(sshCalls(calls).length, 1);
  });

  it('shares one deadline across serial ssh -G runs that each finish within their own timeout', async () => {
    const calls: string[][] = [];
    const state = start(async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git') return { code: 0, stdout: remotesV(aliases(MAX_SSH_LOOKUPS)), stderr: '' };
      return new Promise<Result>((resolveRun) =>
        setTimeout(() => resolveRun({ code: 0, stdout: 'hostname elsewhere.example\n', stderr: '' }), 4_000),
      );
    });
    await waitForUnderMockTimers(() => sshCalls(calls).length === 1, 'the first ssh -G');
    for (let elapsed = 0; elapsed < DETECT_DEADLINE_MS && !state.settled; elapsed += 500) {
      mock.timers.tick(500);
      await flush();
    }
    await waitForUnderMockTimers(() => state.settled, 'the detection to resolve at its deadline');
    assert.deepEqual(state.repos, []);
    // Runs start at 0, 4 and 8 seconds; the one due at 12 seconds is past the deadline.
    assert.ok(sshCalls(calls).length <= 3, `${sshCalls(calls).length} ssh -G runs`);
  });
});

// The deadline timer can fire late on a busy event loop; the monotonic clock decides once a continuation runs past
// it. The wall clock can be corrected either way and decides nothing.
describe('detection deadline by elapsed monotonic time', () => {
  let offset = 0;
  let wallOffset = 0;
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    offset = 0;
    wallOffset = 0;
  });

  /**
   * Mocks setTimeout so that the deadline timer never fires, `performance.now` to move on by `offset` and `Date.now`
   * by `wallOffset`.
   */
  function mockClocks() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const realDate = Date.now.bind(Date);
    const realPerformance = performance.now.bind(performance);
    mock.method(Date, 'now', () => realDate() + wallOffset);
    mock.method(performance, 'now', () => realPerformance() + offset);
  }

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  };

  /** Answers `git remote -v` with `urls` once the test releases it; ssh answers github.com at once. */
  function gatedExec(urls: string[], calls: string[][]) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exec: Exec = async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'git') {
        await gate;
        return { code: 0, stdout: remotesV(urls), stderr: '' };
      }
      return { code: 0, stdout: 'hostname github.com\n', stderr: '' };
    };
    return { exec, release };
  }

  /** Runs a detection of `urls`, moving the clocks by `monotonic` and `wall` ms while git remote -v is pending. */
  async function detectAcross(urls: string[], monotonic: number, wall: number) {
    mockClocks();
    const calls: string[][] = [];
    const { exec, release } = gatedExec(urls, calls);
    const state: { settled: boolean; repos?: string[] } = { settled: false };
    void detectRepo(tmp(), exec, noGhConfig()).then((repos) => {
      state.settled = true;
      state.repos = repos;
    });
    await flush();
    assert.deepEqual(
      calls.map(([c]) => c),
      ['git'],
    );
    offset = monotonic;
    wallOffset = wall;
    release();
    for (let i = 0; i < 100 && !state.settled; i++) await flush();
    assert.equal(state.settled, true, 'the detection did not resolve');
    return { repos: state.repos, ssh: sshCalls(calls).length };
  }

  for (const [name, urls] of [
    ['an SSH remote, starting no ssh -G', ['git@alias-a:o/r.git']],
    ['an HTTPS remote that needs no further process', ['https://github.com/o/r.git']],
  ] as const) {
    it(`names no repository once the monotonic deadline has elapsed while git remote -v was pending, for ${name}`, async () => {
      assert.deepEqual(await detectAcross([...urls], DETECT_DEADLINE_MS, 0), { repos: [], ssh: 0 });
    });

    it(`names no repository past the monotonic deadline though the wall clock went back, for ${name}`, async () => {
      assert.deepEqual(await detectAcross([...urls], DETECT_DEADLINE_MS, -2 * DETECT_DEADLINE_MS), { repos: [], ssh: 0 });
    });

    it(`ignores a wall clock moved past the deadline while the monotonic clock is short of it, for ${name}`, async () => {
      assert.deepEqual(await detectAcross([...urls], 0, 2 * DETECT_DEADLINE_MS), {
        repos: ['github.com/o/r'],
        ssh: urls[0].startsWith('git@') ? 1 : 0,
      });
    });
  }

  it('still names the repository when the monotonic clock stays short of the deadline', async () => {
    assert.deepEqual(await detectAcross(['https://github.com/o/r.git'], DETECT_DEADLINE_MS - 1_000, 0), {
      repos: ['github.com/o/r'],
      ssh: 0,
    });
  });
});

describe('detection deadline after the link identities are built', () => {
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('names no repository when the monotonic clock crosses the deadline while the link identities are built', async () => {
    // The deadline timer never fires; only the clock can stop this detection.
    mock.timers.enable({ apis: ['setTimeout'] });
    const realPerformance = performance.now.bind(performance);
    let offset = 0;
    mock.method(performance, 'now', () => realPerformance() + offset);

    // Building the identity of this remote lowercases its owner or adds its identity to a set; either moves the clock
    // past the deadline. Accepting the remote lowercases only the joined `host/owner/repo`.
    const OWNER = 'IdentityOwner';
    const lower = String.prototype.toLowerCase;
    let building = false;
    const crossDeadline = () => {
      building = true;
      offset = DETECT_DEADLINE_MS;
    };
    mock.method(String.prototype, 'toLowerCase', function (this: string) {
      if (String(this) === OWNER) crossDeadline();
      return lower.call(this);
    });
    const add = Set.prototype.add;
    mock.method(Set.prototype, 'add', function (this: Set<unknown>, value: unknown) {
      if (typeof value === 'string' && lower.call(value).includes('/identityowner/')) crossDeadline();
      return add.call(this, value);
    });

    const calls: string[][] = [];
    const exec = stubExec([`https://github.com/${OWNER}/r.git`], (host) => host, calls);
    const repos = await detectRepo(tmp(), exec, noGhConfig());
    mock.restoreAll();
    assert.equal(building, true, 'the identity of the remote was not built');
    assert.deepEqual(repos, []);
  });
});

describe('detection abort during the hosts lookup', () => {
  for (const [name, urls] of [
    ['an HTTPS remote', ['https://github.com/o/r.git']],
    ['an SSH remote', ['git@github.com:o/r.git']],
  ] as const) {
    it(`names no repository and starts no further process for ${name} when the signal aborts while hosts.yml is read`, async (t) => {
      const controller = new AbortController();
      const calls: string[][] = [];
      const exec: Exec = async (command, args) => {
        calls.push([command, ...args]);
        if (command === 'git') return { code: 0, stdout: remotesV([...urls]), stderr: '' };
        return { code: 0, stdout: 'hostname github.com\n', stderr: '' };
      };
      const env = noGhConfig();
      writeFileSync(join(env.GH_CONFIG_DIR, 'hosts.yml'), 'github.com:\n    user: me\n');
      // lib/bounded-read.ts imports `open` by name; the abort lands once the hosts.yml open has started, before it
      // settles.
      const original = fsPromises.open;
      t.mock.method(fsPromises, 'open', (path: Parameters<typeof original>[0], ...rest: unknown[]) => {
        if (String(path).endsWith('hosts.yml')) controller.abort();
        return (original as (...args: unknown[]) => unknown)(path, ...rest);
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const repos = await detectRepo(tmp(), exec, env, controller.signal);
      assert.equal(controller.signal.aborted, true);
      assert.deepEqual(repos, []);
      assert.deepEqual(
        calls.map(([c]) => c),
        ['git'],
      );
    });
  }
});
