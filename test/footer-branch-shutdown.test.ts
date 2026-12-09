import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { describe, it, type TestContext } from 'node:test';
import timers from 'node:timers';
import { BRANCH_POLL_MS } from '../extensions/footer/branch.ts';
import { defaultInputs, FakeSession, flush, mountFooter, usage, writeGitHead } from './footer-harness.ts';

/** The branch line 1 shows after its branch marker, or undefined when it shows none. */
const shownBranch = (lines: string[]) => /\u2387 ([^\s\u001b]+)/.exec(lines[0] ?? '')?.[1];

type Interval = { callback: () => void; ms: unknown; handle: unknown; cleared: boolean };

/**
 * Mocks setInterval (setImmediate stays real, so the harness can flush) and records every interval: its callback,
 * period and whether it was cleared.
 */
function recordIntervals(t: TestContext): Interval[] {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const intervals: Interval[] = [];
  const mockedSet = globalThis.setInterval as unknown as (...a: unknown[]) => unknown;
  const mockedClear = globalThis.clearInterval as unknown as (h: unknown) => void;
  const set = (callback: () => void, ms?: number, ...args: unknown[]) => {
    const handle = mockedSet(callback, ms, ...args);
    intervals.push({ callback, ms, handle, cleared: false });
    return handle;
  };
  const clear = (handle: unknown) => {
    for (const record of intervals) if (record.handle === handle) record.cleared = true;
    mockedClear(handle);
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

/** Counts file-system calls on paths below `root`, which is how a HEAD read shows whatever reader is used. */
function countReads(t: TestContext, root: string): { count: number } {
  const reads = { count: 0 };
  for (const name of ['statSync', 'lstatSync', 'openSync', 'existsSync', 'readFileSync'] as const) {
    const original = fs[name] as (...a: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      if (String(args[0]).startsWith(root)) reads.count++;
      return original(...args);
    });
  }
  syncBuiltinESMExports();
  return reads;
}

function session(): FakeSession {
  const s = new FakeSession();
  s.user();
  s.assistant(usage(1000, 200, 0, 0, 0.01));
  return s;
}

/** Mounts the footer on branch `main` with recorded intervals and counted file reads below its cwd. */
async function mounted(t: TestContext) {
  const intervals = recordIntervals(t);
  const footer = mountFooter(session(), { ...defaultInputs(), gitBranch: 'main' });
  await footer.start();
  await flush();
  assert.equal(shownBranch(footer.render()), 'main');
  const reads = countReads(t, footer.session.cwd);
  return { footer, intervals, reads };
}

const live = (intervals: Interval[]) => intervals.filter((i) => !i.cleared);

describe('footer branch poll: stops on session shutdown', () => {
  it('clears the poll on session_shutdown without the custom footer being disposed', async (t) => {
    const { footer, intervals, reads } = await mounted(t);
    assert.equal(live(intervals).length, 1, 'the footer must poll HEAD on one interval');
    await footer.emit('session_shutdown', { reason: 'quit' });
    assert.equal(live(intervals).length, 0, 'session_shutdown left the poll interval running');

    writeGitHead(footer.session.cwd, 'after-shutdown');
    reads.count = 0;
    const renders = footer.tui.renders;
    t.mock.timers.tick(5 * BRANCH_POLL_MS);
    assert.equal(reads.count, 0, 'a poll tick read HEAD after session_shutdown');
    assert.equal(footer.tui.renders, renders, 'a poll tick requested a render after session_shutdown');
  });

  it('ignores a poll callback of a footer whose session shut down', async (t) => {
    const { footer, intervals, reads } = await mounted(t);
    const [poll] = intervals;
    assert.ok(poll, 'the footer must poll HEAD on an interval');
    await footer.emit('session_shutdown', { reason: 'quit' });

    // A tick already dispatched when the interval was cleared still runs its callback.
    writeGitHead(footer.session.cwd, 'stale');
    reads.count = 0;
    const renders = footer.tui.renders;
    poll.callback();
    assert.equal(reads.count, 0, 'a stale poll callback read HEAD');
    assert.equal(footer.tui.renders, renders, 'a stale poll callback requested a render');
  });

  it('ignores a poll callback of an earlier mount after a new session mounted', async (t) => {
    const { footer, intervals, reads } = await mounted(t);
    const [first] = intervals;
    assert.ok(first, 'the footer must poll HEAD on an interval');
    await footer.start('new');
    await flush();

    writeGitHead(footer.session.cwd, 'stale');
    reads.count = 0;
    const renders = footer.tui.renders;
    first.callback();
    assert.equal(reads.count, 0, 'a poll callback of the earlier mount read HEAD');
    assert.equal(footer.tui.renders, renders, 'a poll callback of the earlier mount requested a render');
  });

  it('ignores a pi branch-change notice that arrives after session_shutdown', async (t) => {
    const { footer, reads } = await mounted(t);
    await footer.emit('session_shutdown', { reason: 'quit' });
    writeGitHead(footer.session.cwd, 'stale');
    reads.count = 0;
    const renders = footer.tui.renders;
    footer.headChanged();
    assert.equal(reads.count, 0, 'a branch-change notice read HEAD after session_shutdown');
    assert.equal(footer.tui.renders, renders, 'a branch-change notice requested a render after session_shutdown');
  });

  it('disposes harmlessly after session_shutdown and polls on exactly one fresh interval after a new mount', async (t) => {
    const { footer, intervals } = await mounted(t);
    await footer.emit('session_shutdown', { reason: 'quit' });
    assert.doesNotThrow(() => footer.dispose());
    assert.equal(live(intervals).length, 0);

    const before = intervals.length;
    await footer.start('new');
    await flush();
    assert.equal(intervals.length, before + 1, 'a new mount must start exactly one poll interval');
    assert.equal(live(intervals).length, 1);
    assert.equal(intervals.at(-1)!.ms, BRANCH_POLL_MS);

    writeGitHead(footer.session.cwd, 'fresh');
    t.mock.timers.tick(BRANCH_POLL_MS);
    assert.equal(shownBranch(footer.render()), 'fresh', 'the new mount does not poll HEAD');
  });
});
