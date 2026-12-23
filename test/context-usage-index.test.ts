import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import contextUsage from '../extensions/context-usage/index.ts';
import { compactCount } from '../lib/format.ts';
import type { CompactionEntry, ExtensionContext, SessionBoundaryDraft } from '@earendil-works/pi-coding-agent';
import { fakePi, rawSettings, type EventPayload, type PartialEvent } from './helpers/fake-pi.ts';
import { sessionEntries, sessionEntry, type RuntimeSession } from './helpers/session.ts';
import { stub } from './helpers/stub.ts';

type Usage = { tokens: number | null; contextWindow: number; percent: number | null } | undefined;

const TEXT = (percent: number, window: string) =>
  `[context-usage] ${percent}% of ${window} tokens. Informational; act only if your instructions set a context budget.`;

type Entry = { id?: string; parentId?: string | null; type: string; [key: string]: unknown };
type StoredEntry = Entry & { id: string };

// The fake session stores structural entries; these hand them to pi's event fields, which type them fully.
const drafts = (entries: unknown[]) => entries as SessionBoundaryDraft[];
const compactionEntry = (entry: unknown) => entry as CompactionEntry;

/** An in-memory pi session tree; counts the calls that copy or scan the whole session. */
class FakeSession {
  readonly byId = new Map<string, Entry>();
  /** The object each stored entry was appended from; pi persists copies, tests compare originals. */
  readonly original = new Map<string, unknown>();
  leaf: string | null = null;
  scans = 0;
  /** getEntry calls: a walk up the parent chain costs one per entry. */
  lookups = 0;
  #next = 0;

  add(entry: Entry, parentId: string | null): StoredEntry {
    const stored = { ...entry, id: `e${++this.#next}`, parentId };
    this.byId.set(stored.id, stored);
    this.original.set(stored.id, entry);
    return stored;
  }
  append(entry: Entry): Entry {
    const stored = this.add(entry, this.leaf);
    this.leaf = stored.id;
    return stored;
  }
  getLeafId() {
    return this.leaf;
  }
  getLeafEntry() {
    return this.leaf === null ? undefined : this.byId.get(this.leaf);
  }
  getEntry(id: string) {
    this.lookups++;
    return this.byId.get(id);
  }
  getEntryCount() {
    return this.byId.size;
  }
  getBranch(fromId?: string) {
    this.scans++;
    const path: Entry[] = [];
    for (let id = fromId ?? this.leaf; id !== null && id !== undefined; ) {
      const entry = this.byId.get(id)!;
      path.unshift(entry);
      id = entry.parentId ?? null;
    }
    return path;
  }
  getEntries() {
    this.scans++;
    return [...this.byId.values()];
  }
  getTree(): never {
    this.scans++;
    throw new Error('getTree is not expected');
  }
  getSessionId() {
    return 'session';
  }

  /** What extensions receive as `ctx.sessionManager`: one object per session, as pi hands them. */
  readonly view = stub<RuntimeSession>('sessionManager', {
    getLeafId: () => this.getLeafId(),
    getLeafEntry: () => sessionEntry(this.getLeafEntry()),
    getEntry: (id) => sessionEntry(this.getEntry(id)),
    getEntryCount: () => this.getEntryCount(),
    getBranch: (fromId) => sessionEntries(this.getBranch(fromId)),
    getEntries: () => sessionEntries(this.getEntries()),
    getTree: () => this.getTree(),
    getSessionId: () => this.getSessionId(),
  });
}

/** The active branch of the current session, with the array operations the tests use. */
function branchView(current: () => FakeSession) {
  return {
    push(...entries: unknown[]) {
      for (const entry of entries) current().append(entry as Entry);
    },
    at(index: number) {
      const entry = current().getBranch().at(index);
      return entry && current().original.get(entry.id!);
    },
    [Symbol.iterator]() {
      return current().getBranch()[Symbol.iterator]();
    },
  };
}

type ToolResults = EventPayload<'turn_end'>['toolResults'];

const TOOL_RESULTS: ToolResults = [
  { role: 'toolResult', toolCallId: 'call', toolName: 'read', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 0 },
];

function mount(settings: unknown = {}, mode: ExtensionContext['mode'] = 'tui') {
  const { pi, handlers, handler } = fakePi({ getSettings: () => rawSettings(settings) });
  contextUsage(pi);
  const notices: string[] = [];
  const state: { usage: Usage; session: FakeSession; usageCalls: number } = { usage: undefined, session: new FakeSession(), usageCalls: 0 };
  const ctx = {
    mode,
    hasUI: mode === 'tui' || mode === 'rpc',
    model: stub<NonNullable<ExtensionContext['model']>>('model', {
      api: 'anthropic-messages',
      provider: 'anthropic',
      id: 'opus',
      contextWindow: 1_000_000,
    }),
    getContextUsage: () => {
      state.usageCalls++;
      return state.usage;
    },
    get sessionManager() {
      return state.session.view;
    },
    ui: {
      notify(message: string) {
        notices.push(message);
      },
    },
  };
  const branch = branchView(() => state.session);
  /** Entries outside the active branch: a second root that the leaf never reaches. */
  const sibling = {
    push(...entries: unknown[]) {
      for (const entry of entries) state.session.add(entry as Entry, null);
    },
  };
  const start = (reason: EventPayload<'session_start'>['reason'] = 'startup') =>
    handler('session_start')!({ type: 'session_start', reason }, ctx);
  /**
   * Persists the turn's assistant message, runs turn_end and persists the returned entries, as pi does.
   * `beforeTurnEnd` runs after the message is persisted, as a footer render would. `toolResults` are those of the
   * turn's tool calls; a turn without any ends the run unless a message is queued.
   */
  const turn = async (usage: Usage, entries: unknown[] = [], beforeTurnEnd?: () => void, toolResults: ToolResults = []) => {
    state.usage = usage;
    const message = state.session.append({ type: 'message', message: { role: 'assistant' } });
    beforeTurnEnd?.();
    const event = {
      type: 'turn_end',
      entries: drafts(entries),
      continue: false,
      outcome: 'completed',
      messageEntryId: message.id,
      toolResults,
    } satisfies PartialEvent<'turn_end'>;
    const result = (await handler('turn_end')!(event, ctx)) as { entries?: unknown[]; continue?: boolean } | undefined;
    if (result) assert.equal(Object.hasOwn(result, 'continue'), false, 'turn_end must not set continue');
    branch.push(...(result?.entries ?? entries));
    return result;
  };
  /** A turn with tool results; usually, not always, another model call follows it. */
  const toolTurn = (usage: Usage, entries: unknown[] = []) => turn(usage, entries, undefined, TOOL_RESULTS);
  /** Moves the leaf, as /tree navigation does, and fires session_tree. */
  const navigate = async (leafId: string | null) => {
    const oldLeafId = state.session.leaf;
    state.session.leaf = leafId;
    await handler('session_tree')?.({ type: 'session_tree', newLeafId: leafId, oldLeafId }, ctx);
  };
  /** Replaces the session, as /resume, /fork and /new do, and fires session_start. */
  const replace = async (session: FakeSession, reason: 'resume' | 'fork' | 'new') => {
    state.session = session;
    await start(reason);
  };
  return { handlers, handler, ctx, state, branch, sibling, notices, start, turn, toolTurn, navigate, replace };
}

const u = (percent: number | null, contextWindow = 1_000_000): Usage => ({
  tokens: percent === null ? null : (percent / 100) * contextWindow,
  contextWindow,
  percent,
});
const texts = (entries: unknown[] | undefined) =>
  (entries ?? []).flatMap((e) =>
    (e as { customType?: string }).customType === 'context-usage' ? [(e as { content: string }).content] : [],
  );

describe('context-usage extension', () => {
  it('registers turn_end, one context handler and no context_with_system handler', () => {
    const { handlers } = mount();
    assert.ok(handlers.has('turn_end'));
    assert.equal(handlers.get('context')?.length, 1);
    assert.equal(handlers.has('context_with_system'), false);
  });

  it('appends the first available reading after prior proposed entries', async () => {
    const m = mount();
    await m.start();
    assert.equal(await m.turn(undefined), undefined);
    assert.equal(await m.turn(u(null)), undefined);
    const prior = { type: 'custom', customType: 'other', data: 1 };
    const result = await m.turn(u(3.2), [prior]);
    assert.equal(result!.entries![0], prior);
    assert.equal(result!.entries!.length, 2);
    assert.deepEqual(result!.entries![1], {
      type: 'custom_message',
      customType: 'context-usage',
      content: TEXT(3, '1.0M'),
      display: false,
      details: { percent: 3.2, contextWindow: 1_000_000 },
    });
  });

  it('emits again only on a step change, from the persisted session', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(3));
    assert.equal(await m.turn(u(9.5)), undefined);
    assert.deepEqual(texts((await m.turn(u(10)))?.entries), [TEXT(10, '1.0M')]);
    assert.deepEqual(texts((await m.turn(u(45)))?.entries), [TEXT(45, '1.0M')]);
    assert.deepEqual(texts((await m.turn(u(45, 200_000)))?.entries), [TEXT(45, '200k')]);
  });

  it('derives state after a fresh mount (reload, resume) from the branch', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(23));
    const reloaded = mount();
    reloaded.branch.push(...m.branch);
    await reloaded.start();
    assert.equal(await reloaded.turn(u(27)), undefined);
  });

  it('emits a fresh reading after compaction', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(62));
    m.branch.push({ type: 'compaction', summary: 's', firstKeptEntryId: 'x' });
    assert.equal(await m.turn(u(null)), undefined);
    assert.deepEqual(texts((await m.turn(u(64)))?.entries), [TEXT(64, '1.0M')]);
  });

  it('leaves a compaction proposed in the same turn_end alone and reads fresh at the next turn', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(62));
    const compaction = { type: 'compaction', summary: 's', firstKeptEntryId: 'x' };
    assert.equal(await m.turn(u(64), [compaction]), undefined);
    assert.equal(m.branch.at(-1), compaction);
    assert.deepEqual(texts((await m.turn(u(63)))?.entries), [TEXT(63, '1.0M')]);
  });

  it('ignores readings outside the active branch', async () => {
    const m = mount();
    await m.start();
    m.sibling.push({
      type: 'custom_message',
      customType: 'context-usage',
      content: '',
      display: false,
      details: { percent: 23, contextWindow: 1_000_000 },
    });
    assert.deepEqual(texts((await m.turn(u(27)))?.entries), [TEXT(27, '1.0M')]);
  });

  it('honors a fractional step', async () => {
    const m = mount({ contextUsage: { step: 2.5 } });
    await m.start();
    await m.turn(u(5.1));
    assert.equal(await m.turn(u(7.4)), undefined);
    assert.deepEqual(texts((await m.turn(u(7.5)))?.entries), [TEXT(8, '1.0M')]);
  });

  it('emits nothing when off', async () => {
    const m = mount({ contextUsage: { step: 'off' } });
    await m.start();
    assert.equal(await m.turn(u(50)), undefined);
  });

  it('uses the default step and warns for an invalid setting', async () => {
    const m = mount({ contextUsage: { step: -1 } });
    await m.start();
    assert.equal(m.notices.length, 1);
    assert.match(m.notices[0], /contextUsage\.step/);
    await m.turn(u(1));
    assert.equal(await m.turn(u(9)), undefined);
    assert.deepEqual(texts((await m.turn(u(10)))?.entries), [TEXT(10, '1.0M')]);
  });
});

const readingEntryOf = (percent: number, contextWindow = 1_000_000) => ({
  type: 'custom_message',
  customType: 'context-usage',
  content: TEXT(Math.round(percent), '1.0M'),
  display: false,
  details: { percent, contextWindow },
});

describe('context-usage turn_end cost', () => {
  it('does no session or usage work when off', async () => {
    const m = mount({ contextUsage: { step: 'off' } });
    await m.start();
    const ctx = {
      mode: 'tui',
      hasUI: true,
      model: { provider: 'anthropic', id: 'opus' },
      get sessionManager(): never {
        throw new Error('sessionManager accessed with readings off');
      },
      getContextUsage(): never {
        throw new Error('getContextUsage called with readings off');
      },
      ui: { notify() {} },
    };
    const event = { type: 'turn_end', entries: [], continue: false, outcome: 'completed' } satisfies PartialEvent<'turn_end'>;
    assert.equal(await m.handler('turn_end')!(event, ctx), undefined);
  });

  it('does not rescan the branch on consecutive turns of one branch', async () => {
    const m = mount();
    await m.start();
    for (let i = 0; i < 5; i++) m.branch.push({ type: 'message', message: { role: 'user' } });
    const emitted: string[][] = [];
    for (const percent of [3, 5, 12, 14, 19, 21, 35, 36, 8, 9, 41]) emitted.push(texts((await m.turn(u(percent)))?.entries));
    assert.deepEqual(emitted, [
      [TEXT(3, '1.0M')],
      [],
      [TEXT(12, '1.0M')],
      [],
      [],
      [TEXT(21, '1.0M')],
      [TEXT(35, '1.0M')],
      [],
      [],
      [],
      [TEXT(41, '1.0M')],
    ]);
    assert.ok(m.state.session.scans <= 1, `expected at most one full branch scan, got ${m.state.session.scans}`);
  });

  it('keeps parent lookups per turn bounded across a long stretch in one bucket', async () => {
    const m = mount();
    await m.start();
    for (let i = 0; i < 200; i++) m.branch.push({ type: 'message', message: { role: 'user' } });
    assert.deepEqual(texts((await m.turn(u(30)))?.entries), [TEXT(30, '1.0M')]);
    m.state.session.lookups = 0;
    const turns = 100;
    for (let i = 0; i < turns; i++) assert.equal(await m.turn(u(31 + i * 0.05)), undefined);
    assert.ok(m.state.session.lookups <= 2 * turns, `expected at most ${2 * turns} parent lookups, got ${m.state.session.lookups}`);
    assert.equal(m.state.session.scans, 0);
  });

  it('reads at most one usage estimate per turn and shares it with other readers', async () => {
    const { contextEstimate } = await import('../lib/context-estimate.ts');
    const m = mount();
    await m.start();
    await m.turn(u(3));
    m.state.usageCalls = 0;
    const result = await m.turn(u(12), [], () => assert.deepEqual(contextEstimate(m.ctx), u(12)));
    assert.deepEqual(texts(result?.entries), [TEXT(12, '1.0M')]);
    assert.equal(m.state.usageCalls, 1);
  });

  it('follows a tree navigation to a branch without a reading and back', async () => {
    const m = mount();
    await m.start();
    m.branch.push({ type: 'message', message: { role: 'user' } });
    const fork = m.state.session.leaf;
    await m.turn(u(23));
    await m.turn(u(24));
    const tip = m.state.session.leaf;
    await m.navigate(fork);
    assert.deepEqual(texts((await m.turn(u(27)))?.entries), [TEXT(27, '1.0M')]);
    await m.navigate(tip);
    assert.equal(await m.turn(u(27)), undefined);
    assert.deepEqual(texts((await m.turn(u(31)))?.entries), [TEXT(31, '1.0M')]);
  });

  it('follows a leaf that moved to another branch with a different reading', async () => {
    const m = mount();
    await m.start();
    m.branch.push({ type: 'message', message: { role: 'user' } });
    const fork = m.state.session.leaf;
    await m.turn(u(23));
    await m.navigate(fork);
    m.branch.push(readingEntryOf(55));
    assert.equal(await m.turn(u(57)), undefined);
    assert.deepEqual(texts((await m.turn(u(61)))?.entries), [TEXT(61, '1.0M')]);
  });

  it('reads the replacement session after resume, fork and new, even when entry ids repeat', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(23));

    const resumed = new FakeSession();
    resumed.append({ type: 'message', message: { role: 'user' } });
    resumed.append(readingEntryOf(55));
    await m.replace(resumed, 'resume');
    assert.equal(await m.turn(u(57)), undefined);
    assert.deepEqual(texts((await m.turn(u(61)))?.entries), [TEXT(61, '1.0M')]);

    const forked = new FakeSession();
    forked.append({ type: 'message', message: { role: 'user' } });
    forked.append(readingEntryOf(55));
    forked.append({ type: 'message', message: { role: 'assistant' } });
    await m.replace(forked, 'fork');
    assert.equal(await m.turn(u(58)), undefined);

    const fresh = new FakeSession();
    await m.replace(fresh, 'new');
    assert.deepEqual(texts((await m.turn(u(58)))?.entries), [TEXT(58, '1.0M')]);
  });

  it('reads fresh after a compaction persisted between turns, without rescanning on later turns', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(62));
    const compaction = m.state.session.append({ type: 'compaction', summary: 's', firstKeptEntryId: 'x' });
    await m.handler('session_compact')?.(
      { type: 'session_compact', compactionEntry: compactionEntry(compaction), fromExtension: false, reason: 'manual', willRetry: false },
      m.ctx,
    );
    assert.deepEqual(texts((await m.turn(u(63)))?.entries), [TEXT(63, '1.0M')]);
    const scans = m.state.session.scans;
    for (const percent of [64, 65, 66]) assert.equal(await m.turn(u(percent)), undefined);
    assert.equal(m.state.session.scans, scans);
  });
});

const windowReading = (percent: number, contextWindow: number) => ({
  ...readingEntryOf(percent, contextWindow),
  content: TEXT(Math.round(percent), compactCount(contextWindow)),
});

describe('context-usage hysteresis', () => {
  const emittedAt = async (m: ReturnType<typeof mount>, usages: Usage[]) => {
    const emitted: number[] = [];
    for (const usage of usages) if (texts((await m.turn(usage))?.entries).length) emitted.push(usage!.percent!);
    return emitted;
  };

  it('emits only when usage rises above the highest bucket reported', async () => {
    const m = mount();
    await m.start();
    assert.deepEqual(
      await emittedAt(
        m,
        [31, 29, 31, 29, 41].map((p) => u(p)),
      ),
      [31, 41],
    );
  });

  it('emits nothing when usage drops to a lower bucket or returns to a reported one', async () => {
    const m = mount();
    await m.start();
    assert.deepEqual(
      await emittedAt(
        m,
        [45, 18, 3, 12, 45, 49.9, 50].map((p) => u(p)),
      ),
      [45, 50],
    );
  });

  it('bounds a climb from 0 to 100 percent by one reading per bucket', async () => {
    const m = mount();
    await m.start();
    const usages = Array.from({ length: 401 }, (_, i) => u(i * 0.25));
    const emitted = await emittedAt(m, usages);
    assert.ok(emitted.length <= 100 / 10 + 1, `expected at most 11 readings, got ${emitted.length}`);
    assert.deepEqual(emitted, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  });

  it('emits once after a compaction drops usage, then holds the new baseline', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(62));
    m.branch.push({ type: 'compaction', summary: 's', firstKeptEntryId: 'x' });
    assert.deepEqual(
      await emittedAt(
        m,
        [30, 25, 31, 39.9, 40].map((p) => u(p)),
      ),
      [30, 40],
    );
  });

  it('emits on a window change and resets the baseline to the new window', async () => {
    const m = mount();
    await m.start();
    assert.deepEqual(texts((await m.turn(u(45)))?.entries), [TEXT(45, '1.0M')]);
    assert.deepEqual(texts((await m.turn(u(30, 200_000)))?.entries), [TEXT(30, '200k')]);
    assert.equal(await m.turn(u(35, 200_000)), undefined);
    assert.equal(await m.turn(u(25, 200_000)), undefined);
    assert.deepEqual(texts((await m.turn(u(41, 200_000)))?.entries), [TEXT(41, '200k')]);
    assert.deepEqual(texts((await m.turn(u(20)))?.entries), [TEXT(20, '1.0M')]);
  });

  it('derives the baseline from the highest reading on the branch, not the latest', async () => {
    const m = mount();
    m.branch.push(readingEntryOf(45), { type: 'message', message: { role: 'user' } }, readingEntryOf(25));
    await m.start();
    assert.deepEqual(
      await emittedAt(
        m,
        [35, 49, 51].map((p) => u(p)),
      ),
      [51],
    );
  });

  it('ignores readings from before the latest window change in the baseline', async () => {
    const m = mount();
    m.branch.push(windowReading(85, 1_000_000), windowReading(12, 200_000));
    await m.start();
    assert.deepEqual(
      await emittedAt(
        m,
        [15, 25].map((p) => u(p, 200_000)),
      ),
      [25],
    );
  });

  it('ignores readings from before the latest compaction in the baseline', async () => {
    const m = mount();
    m.branch.push(readingEntryOf(85), { type: 'compaction', summary: 's', firstKeptEntryId: 'x' }, readingEntryOf(12));
    await m.start();
    assert.deepEqual(
      await emittedAt(
        m,
        [15, 25].map((p) => u(p)),
      ),
      [25],
    );
  });

  it('derives the baseline after /reload and resume from the session', async () => {
    const m = mount();
    await m.start();
    await emittedAt(
      m,
      [45, 25].map((p) => u(p)),
    );
    const reloaded = mount();
    reloaded.branch.push(...m.branch);
    await reloaded.start('reload');
    assert.deepEqual(
      await emittedAt(
        reloaded,
        [35, 51].map((p) => u(p)),
      ),
      [51],
    );

    const resumed = new FakeSession();
    resumed.append(readingEntryOf(65));
    resumed.append(readingEntryOf(15));
    await m.replace(resumed, 'resume');
    assert.deepEqual(
      await emittedAt(
        m,
        [55, 71].map((p) => u(p)),
      ),
      [71],
    );
  });

  it('uses the baseline of the branch the leaf is on after a tree navigation', async () => {
    const m = mount();
    await m.start();
    await m.turn(u(15));
    const fork = m.state.session.leaf;
    await emittedAt(
      m,
      [45, 25, 30].map((p) => u(p)),
    );
    const tip = m.state.session.leaf;
    await m.navigate(fork);
    assert.deepEqual(
      await emittedAt(
        m,
        [18, 25].map((p) => u(p)),
      ),
      [25],
    );
    await m.navigate(tip);
    assert.deepEqual(
      await emittedAt(
        m,
        [35, 41, 52].map((p) => u(p)),
      ),
      [52],
    );
  });
});

describe('context-usage in print mode', () => {
  it('adds no reading after a turn without tool results, so the answer stays the last message', async () => {
    const m = mount({}, 'print');
    await m.start();
    assert.equal(await m.turn(u(45)), undefined);
    assert.deepEqual(m.branch.at(-1), { type: 'message', message: { role: 'assistant' } });
  });

  it('leaves the entries other extensions proposed for a turn without tool results as they are', async () => {
    const m = mount({}, 'print');
    await m.start();
    const prior = { type: 'custom', customType: 'other', data: 1 };
    assert.equal(await m.turn(u(45), [prior]), undefined);
    assert.equal(m.branch.at(-1), prior);
  });

  it('adds readings after turns with tool results by the step rules', async () => {
    const m = mount({}, 'print');
    await m.start();
    const prior = { type: 'custom', customType: 'other', data: 1 };
    assert.deepEqual((await m.toolTurn(u(3), [prior]))?.entries, [prior, readingEntryOf(3)]);
    assert.equal(await m.toolTurn(u(9.5)), undefined);
    assert.deepEqual(texts((await m.toolTurn(u(12)))?.entries), [TEXT(12, '1.0M')]);
  });

  it('adds no reading after a turn with tool results when off or when a compaction is proposed', async () => {
    const off = mount({ contextUsage: { step: 'off' } }, 'print');
    await off.start();
    assert.equal(await off.toolTurn(u(45)), undefined);

    const compacting = mount({}, 'print');
    await compacting.start();
    assert.equal(await compacting.toolTurn(u(45), [{ type: 'compaction', summary: 's', firstKeptEntryId: 'x' }]), undefined);
  });

  it('adds a skipped reading at the next turn with tool results, in the same step bucket', async () => {
    const m = mount({}, 'print');
    await m.start();
    assert.deepEqual(texts((await m.toolTurn(u(3)))?.entries), [TEXT(3, '1.0M')]);
    assert.equal(await m.turn(u(45)), undefined);
    assert.deepEqual(texts((await m.toolTurn(u(46)))?.entries), [TEXT(46, '1.0M')]);
    assert.equal(await m.toolTurn(u(47)), undefined);
  });

  it('adds no reading to a continued session when the run has no tool results', async () => {
    const m = mount({}, 'print');
    m.branch.push(readingEntryOf(15), { type: 'message', message: { role: 'user' } });
    await m.start('resume');
    assert.equal(await m.turn(u(45)), undefined);
    assert.deepEqual(texts([...m.branch]), [TEXT(15, '1.0M')]);
  });
});

describe('context-usage in the other modes', () => {
  for (const mode of ['tui', 'rpc', 'json'] as const) {
    it(`adds readings after turns with and without tool results in ${mode} mode`, async () => {
      const m = mount({}, mode);
      await m.start();
      assert.deepEqual(texts((await m.turn(u(3)))?.entries), [TEXT(3, '1.0M')]);
      assert.deepEqual(texts((await m.toolTurn(u(12)))?.entries), [TEXT(12, '1.0M')]);
      assert.equal(await m.turn(u(13)), undefined);
      assert.deepEqual(texts((await m.turn(u(25)))?.entries), [TEXT(25, '1.0M')]);
    });
  }
});

describe('context-usage settings notifications', () => {
  it('warns about an unknown setting without the control characters or line breaks in its key', async () => {
    const key = 'k\x1b]0;x\x07\x1b[31m\x9b2J\x85\r\x7f\nz';
    const m = mount({ contextUsage: { [key]: 1 } });

    await m.start();

    assert.equal(m.notices.length, 1);
    assert.doesNotMatch(m.notices[0]!, /[\u0000-\u001f\u007f-\u009f]/);
  });
});
