import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import timers from 'node:timers';
import * as branchModule from '../extensions/footer/branch.ts';
import { defaultInputs, FakeSession, flush, mountFooter, usage, writeGitHead } from './footer-harness.ts';

const KIB = 1024;
const pollMs = (): unknown => (branchModule as { BRANCH_POLL_MS?: unknown }).BRANCH_POLL_MS;

/** The branch line 1 shows after its branch marker, or undefined when it shows none. */
const shownBranch = (lines: string[]) => /\u2387 ([^\s\u001b]+)/.exec(lines[0] ?? '')?.[1];

type Interval = { ms: unknown; handle: unknown; unrefs: number; cleared: boolean };

/**
 * Mocks setInterval (setImmediate stays real, so the harness can flush) and records every interval the footer
 * creates: its period, whether unref() was called on its handle, and whether it was cleared.
 */
function recordIntervals(t: TestContext): Interval[] {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals: Interval[] = [];
  const mockedSet = globalThis.setInterval;
  const mockedClear = globalThis.clearInterval;
  const set = (callback: () => void, ms?: number, ...args: unknown[]) => {
    const handle = (mockedSet as unknown as (...a: unknown[]) => { unref?: () => unknown })(callback, ms, ...args);
    const record: Interval = { ms, handle, unrefs: 0, cleared: false };
    const unref = handle.unref?.bind(handle);
    handle.unref = () => {
      record.unrefs++;
      unref?.();
      return handle;
    };
    intervals.push(record);
    return handle;
  };
  const clear = (handle: unknown) => {
    for (const record of intervals) if (record.handle === handle) record.cleared = true;
    (mockedClear as unknown as (h: unknown) => void)(handle);
  };
  t.mock.method(globalThis, 'setInterval', set);
  t.mock.method(globalThis, 'clearInterval', clear);
  t.mock.method(timers, 'setInterval', set);
  t.mock.method(timers, 'clearInterval', clear);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return intervals;
}

function session(): FakeSession {
  const s = new FakeSession();
  s.user();
  s.assistant(usage(1000, 200, 0, 0, 0.01));
  return s;
}

/** Mounts the footer on branch `main`; pi's getGitBranch() would report `from-pi` and no pi notice is ever sent. */
async function mounted(t: TestContext) {
  const intervals = recordIntervals(t);
  const footer = mountFooter(session(), { ...defaultInputs(), gitBranch: 'main' });
  footer.data.getGitBranch = () => 'from-pi';
  await footer.start();
  await flush();
  assert.equal(shownBranch(footer.render()), 'main');
  const head = join(footer.session.cwd, '.git', 'HEAD');
  return { footer, intervals, head };
}

describe('footer branch refresh: polls HEAD without a pi notice', () => {
  it('exports BRANCH_POLL_MS as 1 s', () => {
    assert.equal(pollMs(), 1000);
  });

  it('creates one interval at mount, of BRANCH_POLL_MS', async (t) => {
    const { intervals } = await mounted(t);
    assert.equal(intervals.length, 1, 'the footer must poll HEAD on one interval');
    assert.equal(intervals[0]!.ms, 1000);
    assert.equal(intervals[0]!.ms, pollMs());
  });

  it('unrefs the interval so it never keeps the process alive', async (t) => {
    const { intervals } = await mounted(t);
    assert.equal(intervals.length, 1, 'the footer must poll HEAD on one interval');
    assert.ok(intervals[0]!.unrefs > 0, 'the poll interval was not unref()ed');
  });

  it('shows a branch changed on disk after one tick, not before', async (t) => {
    const { footer } = await mounted(t);
    writeGitHead(footer.session.cwd, 'next');
    t.mock.timers.tick(999);
    assert.equal(shownBranch(footer.render()), 'main', 'the branch changed before the poll tick');
    t.mock.timers.tick(1);
    assert.equal(shownBranch(footer.render()), 'next');
  });

  it('clears the branch after a tick when the same-branch HEAD grows past MAX_HEAD_BYTES', async (t) => {
    const { footer, head } = await mounted(t);
    const ref = 'ref: refs/heads/main\n';
    writeFileSync(head, ref + ' '.repeat(4 * KIB + 1 - ref.length));
    t.mock.timers.tick(1000);
    assert.equal(shownBranch(footer.render()), undefined);
  });

  it('clears the branch after a tick when .git is removed', async (t) => {
    const { footer } = await mounted(t);
    rmSync(join(footer.session.cwd, '.git'), { recursive: true, force: true });
    t.mock.timers.tick(1000);
    assert.equal(shownBranch(footer.render()), undefined);
  });

  it('requests a render on a tick that changes the branch, and none on a tick that does not', async (t) => {
    const { footer } = await mounted(t);
    writeGitHead(footer.session.cwd, 'next');
    const before = footer.tui.renders;
    t.mock.timers.tick(1000);
    assert.equal(footer.tui.renders, before + 1, 'a changed branch must request exactly one render');
    t.mock.timers.tick(1000);
    t.mock.timers.tick(1000);
    assert.equal(footer.tui.renders, before + 1, 'a tick with an unchanged branch requested a render');
  });

  it('stops polling after dispose()', async (t) => {
    const { footer, intervals } = await mounted(t);
    assert.equal(intervals.length, 1, 'the footer must poll HEAD on one interval');
    assert.equal(intervals[0]!.cleared, false);
    footer.dispose();
    assert.equal(intervals[0]!.cleared, true, 'dispose() did not clear the poll interval');
    const before = footer.tui.renders;
    writeGitHead(footer.session.cwd, 'after-dispose');
    t.mock.timers.tick(5000);
    assert.equal(footer.tui.renders, before, 'a poll tick ran after dispose()');
  });
});
