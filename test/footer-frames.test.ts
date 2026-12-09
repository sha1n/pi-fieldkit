import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { contextEstimate } from '../lib/context-estimate.ts';
import { THEMED_STATUS, type ThemedStatus } from '../lib/themed-status.ts';
import {
  claude,
  defaultInputs,
  FakeSession,
  flush,
  fromScratch,
  gpt,
  mountFooter,
  NOT_A_REPO,
  repoResult,
  usage,
  writeGitHead,
} from './footer-harness.ts';

const SCANS = [
  'getEntries',
  'getBranch',
  'getTree',
  'getChildren',
  'getSessionName',
  'getEntry',
  'getLeafEntry',
  'buildContextEntries',
  'buildSessionProjection',
];
const scans = (session: FakeSession) => Object.fromEntries(SCANS.filter((k) => session.calls[k]).map((k) => [k, session.calls[k]]));

/** A session with assistant turns, tool results, an auxiliary usage entry and a cache-reading turn. */
function busySession(turns = 3) {
  const session = new FakeSession();
  for (let i = 0; i < turns; i++) {
    session.user();
    session.assistant(usage(1000 + i, 200 + i, 500 * i, 100, 0.01));
    session.toolResult(i % 2 ? usage(10, 0, 0, 0, 0.001) : undefined);
  }
  session.usageEntry(usage(300, 40, 0, 0, 0.002));
  return session;
}

/** Renders, lets the deferred session refresh run, and renders again. */
async function settled(footer: { render(width?: number): string[] }, width?: number) {
  footer.render(width);
  await flush();
  return footer.render(width);
}

async function mounted(session = busySession(), inputs = defaultInputs()) {
  const footer = mountFooter(session, inputs);
  await footer.start();
  await flush();
  return footer;
}

describe('footer usage totals', () => {
  // Today's semantics. Totals cover every entry getEntries() returns, inactive branches included,
  // and the cache-hit figure comes from the last assistant message in session (append) order.
  it('counts entries on inactive branches and takes the cache hit from the last appended assistant message', async () => {
    const session = new FakeSession();
    const root = session.user();
    session.assistant(usage(1000, 100, 3000, 1000, 0.5));
    session.branch(root);
    session.assistant(usage(2000, 200, 1000, 0, 0.25));
    session.branch(root);
    const footer = await mounted(session);

    const out = footer.render().join('\n');

    assert.match(out, /↑3\.0k ↓300 R4\.0k W1\.0k CH33\.3%/);
    assert.match(out, /\$0\.750/);
  });

  it('matches a from-scratch render after each append', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    for (const append of [
      () => session.user(),
      () => session.assistant(usage(5000, 700, 9000, 0, 0.04)),
      () => session.toolResult(usage(1, 1, 0, 0, 0.0001)),
      () => session.usageEntry(usage(50, 5, 0, 0, 0.003)),
      () => session.compaction(usage(8000, 900, 0, 0, 0.02)),
      () => session.compaction(),
    ]) {
      append();
      assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
    }
  });

  it('matches a from-scratch render when several entries land between two frames', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    session.user();
    session.assistant(usage(10, 20, 30, 40, 0.5));
    session.toolResult(usage(1, 2, 0, 0, 0.1));
    session.assistant(usage(11, 21, 0, 0, 0.6));

    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
  });

  it('matches a from-scratch render across tree navigation, with and without a branch summary', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    const fork = session.rawEntries()[1].id;

    session.branch(fork);
    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));

    session.assistant(usage(77, 7, 0, 0, 0.07));
    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));

    // Entries appended on the old branch, then a summary rooted elsewhere, all before the next frame.
    session.assistant(usage(5, 5, 5, 5, 0.05));
    session.branchWithSummary(fork, usage(400, 40, 0, 0, 0.04));
    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));

    session.branchWithSummary(null);
    session.user();
    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
  });

  for (const reason of ['new', 'resume', 'fork'] as const) {
    // Pi reuses the session manager object and replaces its entries.
    it(`matches a from-scratch render after session_start for ${reason}`, async () => {
      const session = busySession(4);
      const footer = await mounted(session);
      footer.render();

      if (reason === 'new') session.newSession();
      if (reason === 'resume') session.load(busySession(2).rawEntries());
      if (reason === 'fork') session.fork(session.rawEntries()[4].id);
      await footer.start(reason);
      await flush();

      assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
      session.assistant(usage(123, 45, 0, 0, 0.5));
      assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
    });
  }

  // /reload loads a new extension instance against the same session manager.
  it('matches a from-scratch render after /reload', async () => {
    const session = busySession();
    const before = await mounted(session);
    before.render();
    session.assistant(usage(9, 9, 9, 9, 0.9));
    before.render();

    const after = mountFooter(session, before.inputs);
    await after.start('reload');
    await flush();
    session.user();

    assert.deepEqual(await settled(after), await fromScratch(session, before.inputs));
  });

  it('does not copy or scan the session again when entries are appended', async () => {
    const session = busySession(50);
    const footer = await mounted(session);
    footer.render();
    session.resetCounters();

    session.assistant(usage(1, 1, 0, 0, 0.01));
    await settled(footer);
    session.toolResult();
    session.usageEntry(usage(1, 1, 0, 0, 0.01));
    await settled(footer);

    assert.equal(session.calls.getEntries ?? 0, 0, 'getEntries() copies the whole session');
    assert.equal(session.calls.getTree ?? 0, 0, 'getTree() copies the whole session');
  });

  it('does the same session work per append whatever the session length', async () => {
    const workPerAppend = async (turns: number) => {
      const session = busySession(turns);
      const footer = await mounted(session);
      footer.render();
      session.resetCounters();
      session.assistant(usage(1, 1, 0, 0, 0.01));
      await settled(footer);
      session.toolResult();
      session.user();
      await settled(footer);
      return session.work;
    };

    const short = await workPerAppend(3);
    const long = await workPerAppend(1000);

    assert.equal(long, short, `entries touched for 3 appends: ${short} in a short session, ${long} in a long one`);
  });
});

describe('footer frames with unchanged inputs', () => {
  it('reads nothing from the session and does no layout or paint work', async () => {
    const footer = await mounted();
    footer.inputs.statuses.set('where:pr', '● PR #1');
    const first = footer.render();
    footer.session.resetCounters();
    footer.theme.calls = 0;
    footer.estimate.calls = 0;

    const again = footer.render();
    footer.render();

    assert.deepEqual(again, first);
    assert.deepEqual(scans(footer.session), {}, 'session accessors called on an unchanged frame');
    assert.equal(footer.estimate.calls, 0, 'getContextUsage() called on an unchanged frame');
    assert.equal(footer.theme.calls, 0, 'theme painted on an unchanged frame');
  });

  // Each input invalidates the cached frame on its own.
  const changes: [string, (f: Awaited<ReturnType<typeof mounted>>) => void | Promise<void>, number?][] = [
    [
      'an appended entry',
      (f) => {
        f.session.assistant(usage(4000, 400, 0, 0, 0.4));
      },
    ],
    [
      'tree navigation',
      (f) => {
        f.session.branch(f.session.rawEntries()[0].id);
      },
    ],
    [
      'the model',
      (f) => {
        f.inputs.model = gpt();
      },
    ],
    [
      'the model to none',
      (f) => {
        f.inputs.model = undefined;
      },
    ],
    ['the width', () => {}, 90],
    [
      'a status set in place',
      (f) => {
        f.inputs.statuses.set('usage:quota', '42% quota');
      },
    ],
    [
      'a status changed in place',
      (f) => {
        f.inputs.statuses.set('where:pr', '● PR #2');
      },
    ],
    [
      'a status removed in place',
      (f) => {
        f.inputs.statuses.delete('where:pr');
      },
    ],
    [
      'the git branch',
      (f) => {
        f.inputs.gitBranch = 'feature/x';
        f.branchChanged();
      },
    ],
    [
      'the thinking level',
      (f) => {
        f.inputs.thinking = 'low';
      },
    ],
    [
      'the session name',
      (f) => {
        f.session.sessionInfo('renamed');
      },
    ],
    [
      'the provider count',
      (f) => {
        f.inputs.providers = 3;
      },
    ],
    [
      'the OAuth login',
      (f) => {
        f.inputs.oauth = true;
      },
    ],
  ];
  for (const [what, change, width = 200] of changes) {
    it(`re-renders when ${what} changes`, async () => {
      const footer = await mounted();
      footer.inputs.statuses.set('where:pr', '● PR #1');
      footer.render();
      const before = footer.render();

      await change(footer);

      const after = await settled(footer, width);
      assert.notDeepEqual(after, before, 'the change does not show in the footer');
      assert.deepEqual(after, await fromScratch(footer.session, footer.inputs, width));
    });
  }

  it('re-renders when the repository label arrives', async () => {
    const session = busySession();
    const footer = mountFooter(session, defaultInputs(), 'manual');
    await footer.start();
    footer.render();
    footer.render();

    footer.execs[0].resolve(repoResult('/tmp/project', '/tmp/project/.git'));
    await flush();

    assert.deepEqual(footer.render(), await fromScratch(session, footer.inputs, 200, repoResult('/tmp/project', '/tmp/project/.git')));
  });
});

describe('footer themed statuses', () => {
  const themed = (text: string): ThemedStatus => ({ key: 'where:pr', text, build: (theme) => theme.fg('accent', '● PR #1') });

  it('redraws a themed status in the new theme when pi invalidates the footer on a theme change', async () => {
    const footer = await mounted();
    footer.inputs.statuses.set('where:pr', 'built with the old theme');
    footer.pi.events.emit(THEMED_STATUS, themed('built with the old theme'));
    assert.match(footer.render().join('\n'), /\x1b\[36m● PR #1/);

    footer.theme.codes = { ...footer.theme.codes, accent: 35 };
    footer.invalidate();

    const lines = footer.render().join('\n');
    assert.match(lines, /\x1b\[35m● PR #1/);
    assert.doesNotMatch(lines, /old theme/);
  });

  it('shows the status as set once it no longer equals the text published with the builder', async () => {
    const footer = await mounted();
    footer.inputs.statuses.set('where:pr', 'first');
    footer.pi.events.emit(THEMED_STATUS, themed('first'));
    footer.inputs.statuses.set('where:pr', 'second');

    const lines = footer.render().join('\n');
    assert.match(lines, /second/);
    assert.doesNotMatch(lines, /PR #1/);
  });
});

describe('footer session name', () => {
  it('is read at most once per session revision', async () => {
    const session = busySession();
    session.sessionInfo('first');
    const footer = await mounted(session);
    session.resetCounters();

    footer.render();
    footer.render();
    footer.render();
    assert.ok((session.calls.getSessionName ?? 0) <= 1, `getSessionName() called ${session.calls.getSessionName} times for one revision`);

    session.user();
    footer.render();
    footer.render();
    footer.render();
    assert.ok((session.calls.getSessionName ?? 0) <= 2, `getSessionName() called ${session.calls.getSessionName} times for two revisions`);
  });

  it('shows a rename and a cleared name', async () => {
    const session = busySession();
    session.sessionInfo('first');
    const footer = await mounted(session);
    assert.match(footer.render().join('\n'), /first/);

    session.sessionInfo('second');
    assert.match((await settled(footer)).join('\n'), /second/);

    session.sessionInfo('');
    const out = await settled(footer);
    assert.doesNotMatch(out.join('\n'), /second|first/);
    assert.deepEqual(out, await fromScratch(session, footer.inputs));
  });
});

describe('footer context estimate', () => {
  it('reuses the estimate the context-usage extension computed at the same revision', async () => {
    const footer = await mounted();
    // A new revision, so the context-usage extension computes the estimate before the footer refreshes.
    footer.session.user();
    footer.estimate.calls = 0;

    contextEstimate(footer.ctx);
    await settled(footer);

    assert.equal(footer.estimate.calls, 1, 'getContextUsage() recomputed by the footer at the same revision');
  });

  it('shares its estimate with the context-usage extension at the same revision', async () => {
    const footer = await mounted();
    footer.session.assistant(usage(1, 1, 0, 0, 0));
    footer.estimate.calls = 0;

    footer.render();
    contextEstimate(footer.ctx);
    await settled(footer);

    assert.equal(footer.estimate.calls, 1, 'getContextUsage() computed twice at the same revision');
  });
});

describe('footer repository label', () => {
  it('ignores a git result that arrives after the session was replaced', async () => {
    const session = busySession();
    const footer = mountFooter(session, defaultInputs(), 'manual');
    await footer.start();
    footer.render();
    session.newSession();
    await footer.start('new');
    footer.execs[1].resolve(NOT_A_REPO);
    await flush();
    const current = footer.render();
    footer.tui.renders = 0;

    footer.execs[0].resolve(repoResult('/tmp/project', '/tmp/project/.git'));
    await flush();

    assert.equal(footer.tui.renders, 0, 'stale git result requested a render of the new session footer');
    assert.deepEqual(footer.render(), current);
  });

  it('ignores a git result that arrives after session_shutdown', async () => {
    const footer = mountFooter(busySession(), defaultInputs(), 'manual');
    await footer.start();
    footer.render();
    await footer.emit('session_shutdown', { reason: 'reload' });
    footer.tui.renders = 0;

    footer.execs[0].resolve(repoResult('/tmp/project', '/tmp/project/.git'));
    await flush();

    assert.equal(footer.tui.renders, 0, 'git result from a shut-down instance requested a render');
  });

  it('ignores a git result that arrives after the footer was disposed', async () => {
    const footer = mountFooter(busySession(), defaultInputs(), 'manual');
    const setFooter = footer.ctx.ui.setFooter;
    let factory: Parameters<typeof setFooter>[0];
    footer.ctx.ui.setFooter = (f) => {
      factory = f;
      setFooter(f);
    };
    await footer.start();
    const component = factory!(footer.tui, footer.theme, footer.data);
    component.render(200);
    component.dispose?.();
    footer.tui.renders = 0;

    footer.execs[0].resolve(repoResult('/tmp/project', '/tmp/project/.git'));
    await flush();

    assert.equal(footer.tui.renders, 0, 'git result requested a render of a disposed footer');
  });

  it('caps git output and time and aborts git on session_shutdown', async () => {
    const footer = mountFooter(busySession(), defaultInputs(), 'manual');
    await footer.start();
    const { signal, maxBuffer, timeout } = footer.execs[0].options ?? {};
    assert.equal(timeout, 5000, 'git timeout');
    assert.ok(typeof maxBuffer === 'number' && maxBuffer > 0 && maxBuffer <= 1024 * 1024, `maxBuffer ${maxBuffer}`);
    assert.ok(signal, 'git received no abort signal');
    assert.equal(signal.aborted, false);

    await footer.emit('session_shutdown', { reason: 'quit' });

    assert.equal(signal.aborted, true);
  });

  it('aborts the git of a replaced session when the next session starts', async () => {
    const session = busySession();
    const footer = mountFooter(session, defaultInputs(), 'manual');
    await footer.start();
    const { signal } = footer.execs[0].options ?? {};
    assert.ok(signal, 'git received no abort signal');
    session.newSession();
    await footer.start('new');

    assert.equal(signal.aborted, true);
    assert.equal(footer.execs[1].options?.signal?.aborted, false);
  });

  for (const [name, result] of [
    ['truncated with a nonzero exit', { ...repoResult('/tmp/project', '/tmp/project/.git'), code: 1, truncated: true }],
    ['truncated', { ...repoResult('/tmp/project', '/tmp/project/.git'), truncated: true }],
    ['nonzero', { ...repoResult('/tmp/project', '/tmp/project/.git'), code: 1 }],
  ] as const) {
    it(`keeps the folder label when the git result is ${name}`, async () => {
      const session = busySession();
      const footer = mountFooter(session, defaultInputs(), 'manual');
      await footer.start();

      footer.execs[0].resolve(result);
      await flush();

      assert.deepEqual(footer.render(), await fromScratch(session, footer.inputs, 200, NOT_A_REPO));
    });
  }

  it('runs git once per session start, never on a render', async () => {
    const footer = mountFooter(busySession(), defaultInputs(), 'manual');
    await footer.start();
    for (let i = 0; i < 5; i++) footer.render(100 + i);

    assert.equal(footer.execs.length, 1);
    assert.deepEqual(footer.execs[0].args, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  });
});

describe('footer render path', () => {
  it('reads no entries and computes no estimate, even when the revision needs a rescan', async () => {
    const session = busySession(20);
    const footer = await mounted(session);
    footer.render();
    const fork = session.rawEntries()[1].id;
    session.assistant(usage(5, 5, 5, 5, 0.05));
    session.branchWithSummary(fork, usage(400, 40, 0, 0, 0.04));
    session.resetCounters();
    footer.estimate.calls = 0;

    footer.render();
    footer.render(90);

    assert.deepEqual(scans(session), {}, 'render() read or walked session entries');
    assert.equal(session.calls.getEntries ?? 0, 0);
    assert.equal(footer.estimate.calls, 0, 'render() called getContextUsage()');
    assert.ok(session.work <= 4, `render() touched ${session.work} entries`);
  });

  it('shows the previous frame for one tick after a mutation, then requests a render of the fresh one', async () => {
    const session = busySession();
    const footer = await mounted(session);
    const before = footer.render();
    session.assistant(usage(4000, 400, 0, 0, 0.4));
    footer.tui.renders = 0;

    assert.deepEqual(footer.render(), before);
    assert.equal(footer.tui.renders, 0);
    await flush();

    assert.equal(footer.tui.renders, 1, 'the deferred refresh did not request a render');
    const fresh = footer.render();
    assert.notDeepEqual(fresh, before);
    assert.deepEqual(fresh, await fromScratch(session, footer.inputs));
  });

  it('coalesces the refreshes several frames schedule into one', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    session.assistant(usage(1, 1, 0, 0, 0.01));
    footer.estimate.calls = 0;
    footer.tui.renders = 0;

    footer.render();
    footer.render(90);
    footer.render(100);
    await flush();

    assert.equal(footer.tui.renders, 1);
    assert.equal(footer.estimate.calls, 1);
  });

  it('counts an append followed by navigating back before the next frame', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    const leaf = session.leafId!;

    session.assistant(usage(700, 70, 0, 0, 0.07));
    session.branch(leaf);

    const out = await settled(footer);
    assert.match(out.join('\n'), /\$0\.1/);
    assert.deepEqual(out, await fromScratch(session, footer.inputs));
  });

  it('counts an append followed by navigating back without an entry count or any event', async () => {
    const session = busySession();
    const footer = mountFooter(session);
    delete (footer.ctx.sessionManager as Record<string, unknown>).getEntryCount;
    await footer.start();
    await flush();
    footer.render();
    const leaf = session.leafId!;

    session.assistant(usage(700, 70, 0, 0, 0.07));
    session.branch(leaf);

    const out = await settled(footer);
    assert.match(out.join('\n'), /\$0\.1/);
    assert.deepEqual(out, await fromScratch(session, footer.inputs));
  });

  it('stops requesting renders once a snapshot without an entry count is unchanged', async () => {
    const footer = mountFooter(busySession());
    delete (footer.ctx.sessionManager as Record<string, unknown>).getEntryCount;
    await footer.start();
    await flush();
    footer.render();
    await flush();
    footer.tui.renders = 0;

    footer.render();
    await flush();

    assert.equal(footer.tui.renders, 0);
  });

  it('does no session work after the footer is disposed', async () => {
    const session = busySession();
    const footer = await mounted(session);
    footer.render();
    session.assistant(usage(1, 1, 0, 0, 0.01));
    footer.render();
    footer.dispose();
    session.resetCounters();
    footer.estimate.calls = 0;
    footer.tui.renders = 0;

    await flush();
    for (const event of ['message_end', 'session_tree', 'session_compact', 'model_select'] as const) await footer.emit(event, {});
    session.user();
    await flush();

    assert.deepEqual(session.calls, {}, 'session read after the footer was disposed');
    assert.equal(footer.estimate.calls, 0);
    assert.equal(footer.tui.renders, 0);
  });

  it('never reads the git branch while rendering, and never through pi', async () => {
    const footer = mountFooter(busySession());
    let piReads = 0;
    const getGitBranch = footer.data.getGitBranch;
    footer.data.getGitBranch = () => {
      piReads++;
      return getGitBranch();
    };
    await footer.start();
    await flush();
    assert.match(footer.render().join('\n'), /\bmain\b/);

    // HEAD changes on disk without a branch-change notice: render() keeps the branch it read at mount.
    writeGitHead(footer.session.cwd, 'feature/z');
    footer.render();
    footer.render(90);
    footer.session.user();
    await settled(footer);
    assert.doesNotMatch(footer.render().join('\n'), /feature\/z/, 'render() read HEAD');

    footer.inputs.gitBranch = 'feature/y';
    footer.branchChanged();
    assert.match(footer.render().join('\n'), /feature\/y/);
    assert.equal(piReads, 0, "the footer called pi's uncapped getGitBranch()");
  });

  it('counts an append followed by navigating back without an entry count, on the message event', async () => {
    const session = busySession();
    const footer = mountFooter(session);
    delete (footer.ctx.sessionManager as Record<string, unknown>).getEntryCount;
    await footer.start();
    await flush();
    footer.render();
    const leaf = session.leafId!;

    session.assistant(usage(700, 70, 0, 0, 0.07));
    session.branch(leaf);
    await footer.emit('message_end', { message: { role: 'assistant' } });

    assert.deepEqual(await settled(footer), await fromScratch(session, footer.inputs));
  });
});

// Line 1 as captured before the performance change, byte for byte; the main row as the tree layout draws it.
describe('footer output', () => {
  it('renders the same text as before for a representative session', async () => {
    const session = busySession(3);
    session.compaction(usage(2000, 300, 0, 0, 0.05));
    session.sessionInfo('golden');
    const inputs = { ...defaultInputs(), model: claude(), providers: 2, gitBranch: 'user/ENG-1-golden' };
    inputs.statuses = new Map([
      ['where:pr', '● PR #7'],
      ['usage:quota', '12%  quota\n'],
      ['zeta', 'other   status'],
      ['alpha', '   '],
    ]);
    const footer = mountFooter(session, inputs, repoResult('/tmp/project', '/tmp/project/.git'));
    await footer.start();
    await flush();

    // Line 1 is compared byte for byte; the main row by its text, its styling being covered by the layout tests.
    for (const [width, golden] of [
      [160, GOLDEN_160],
      [60, GOLDEN_60],
      [34, GOLDEN_34],
    ] as const) {
      const [line1, ...rest] = footer.render(width);
      assert.equal(line1, golden[0], `line 1 at ${width}`);
      assert.deepEqual(
        rest.map((line) => stripVTControlCharacters(line)),
        golden.slice(1),
        `main row at ${width}`,
      );
    }
  });
});

const GOLDEN_160: string[] = [
  '\u001b[2mproject\u001b[0m  \u001b[90m⎇ user/ENG-1-golden\u001b[0m                                                                                                       other status  \u001b[2mgolden\u001b[0m  ● PR #7',
  ' ◆ main  (anthropic) x • high  ↑5.3k ↓943 R1.5k W300 CH47.6%  $0.083  12% quota                                                                        12k/200k ',
];
const GOLDEN_60: string[] = [
  '\u001b[2mproject\u001b[0m  \u001b[90m⎇ user/ENG-1-golden\u001b[0m   other status  \u001b[2mgolden\u001b[0m  ● PR #7',
  ' ◆ main  x • high  ↑5.3k ↓943 R1.5k W300 CH47.…    12k/200k ',
];
const GOLDEN_34: string[] = [
  '\u001b[2mproject\u001b[0m  \u001b[90m⎇ …/ENG-1-golden\u001b[0m  ● PR #7',
  ' ◆ main  x • high  ↑…    12k/200k ',
  'other status',
];
