import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides these packages at runtime; tests run without pi installed.
const PI_TUI = module(`
export class Input {
  constructor() { this.value = ''; this.focused = false; }
  getValue() { return this.value; }
  setValue(value) { this.value = value; }
  handleInput(data) { if (!data.startsWith('\\x1b') && data >= ' ') this.value += data; }
  invalidate() {}
  render() { return ['> ' + this.value]; }
}
export const truncateToWidth = (text, width) => text.slice(0, width);
export const getKeybindings = () => ({ matches: () => false });
export const decodePrintableKey = () => undefined;
export const visibleWidth = (text) => text.length;
`);
const PI_CODING_AGENT = module(`
export const getAgentDir = () => globalThis.__budgetAgentDir;
export const parseSkillBlock = () => null;
`);

/**
 * Observes the file system work prompts.ts does: bytes read per file, files opened, files stat'ed and directory entries
 * handed to it by `readdir` or `opendir`. `ghosts` adds that many nonexistent `.jsonl` entries to a listed directory.
 */
type Probe = {
  bytes: number;
  bytesByPath: Map<string, number>;
  opened: string[];
  stats: number;
  entries: number;
  ghosts: Map<string, number>;
  /** Directory handles opened by `opendir`, entry reads started on them (`read()` or iteration), and handles closed. */
  dirsOpened: number;
  dirReads: number;
  dirsClosed: number;
  /** Holds the entry read with this 1-based number until the returned promise settles. */
  readGate?: (read: number) => Promise<void> | undefined;
};
const probe: Probe = {
  bytes: 0,
  bytesByPath: new Map(),
  opened: [],
  stats: 0,
  entries: 0,
  ghosts: new Map(),
  dirsOpened: 0,
  dirReads: 0,
  dirsClosed: 0,
};
Object.assign(globalThis, { __budgetProbe: probe });
const PROBED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
const probe = globalThis.__budgetProbe;
const ghost = (dir, i) => ({
  name: 'ghost-' + i + '.jsonl', parentPath: dir, path: dir,
  isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
  isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false,
});
export async function readdir(path, options) {
  const dir = String(path);
  const real = await fs.readdir(path, options);
  const extra = probe.ghosts.get(dir) ?? 0;
  const withTypes = typeof options === 'object' && options !== null && options.withFileTypes;
  for (let i = 0; i < extra; i++) real.push(withTypes ? ghost(dir, i) : ghost(dir, i).name);
  probe.entries += real.length;
  return real;
}
export async function opendir(path, ...rest) {
  const dir = String(path);
  const real = await fs.opendir(path, ...rest);
  probe.dirsOpened++;
  const extra = probe.ghosts.get(dir) ?? 0;
  let i = 0;
  let realDone = false;
  let closed = false;
  const next = async () => {
    const read = ++probe.dirReads;
    await probe.readGate?.(read);
    if (!realDone) {
      const entry = await real.read();
      if (entry) { probe.entries++; return entry; }
      realDone = true;
    }
    if (i < extra) { probe.entries++; return ghost(dir, i++); }
    return null;
  };
  const close = async () => { if (!closed) { closed = true; probe.dirsClosed++; await real.close(); } };
  return {
    path: real.path,
    read(callback) { return callback ? void next().then((e) => callback(null, e), callback) : next(); },
    close(callback) { return callback ? void close().then(() => callback(null), callback) : close(); },
    closeSync() { if (!closed) { closed = true; probe.dirsClosed++; real.closeSync(); } },
    async *[Symbol.asyncIterator]() {
      try { for (let e = await next(); e; e = await next()) yield e; } finally { await close(); }
    },
    async [Symbol.asyncDispose]() { await close(); },
  };
}
export async function stat(path, ...rest) { probe.stats++; return fs.stat(path, ...rest); }
export async function open(path, ...rest) {
  const file = String(path);
  probe.opened.push(file);
  const handle = await fs.open(path, ...rest);
  const read = handle.read.bind(handle);
  handle.read = async (...args) => {
    const result = await read(...args);
    probe.bytes += result.bytesRead;
    probe.bytesByPath.set(file, (probe.bytesByPath.get(file) ?? 0) + result.bytesRead);
    return result;
  };
  return handle;
}
`);
// Counts the candidates the picker tests, through the `matchesTerms` it imports from prompts.ts.
const PROMPTS_URL = new URL('../extensions/prompt-search/prompts.ts', import.meta.url).href;
const filterCalls = { count: 0 };
Object.assign(globalThis, { __budgetFilterCalls: filterCalls });
const COUNTED_PROMPTS = module(`
import * as real from ${JSON.stringify(PROMPTS_URL)};
export * from ${JSON.stringify(PROMPTS_URL)};
export function matchesTerms(haystack, terms) { globalThis.__budgetFilterCalls.count++; return real.matchesTerms(haystack, terms); }
`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/extensions/prompt-search/prompts.ts')) {
      return { url: PROBED_FS, shortCircuit: true };
    }
    if (specifier === './prompts.ts' && context.parentURL?.endsWith('/extensions/prompt-search/picker.ts')) {
      return { url: COUNTED_PROMPTS, shortCircuit: true };
    }
    if (specifier === '@earendil-works/pi-tui') return { url: PI_TUI, shortCircuit: true };
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const prompts = await import('../extensions/prompt-search/prompts.ts');
const { collectPrompts } = prompts;
const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { default: promptSearch } = await import('../extensions/prompt-search/index.ts');

type SavedPrompt = Awaited<ReturnType<typeof collectPrompts>>[number];
// The options this contract adds; cast so the file loads against the current signatures.
type CollectOptions = { onPrompts?: (prompts: SavedPrompt[]) => void; onTruncated?: () => void; signal?: AbortSignal };
const collect = (location: { root: string; grouped: boolean }, options: CollectOptions = {}) =>
  (collectPrompts as (l: typeof location, lookback: undefined, o: CollectOptions) => Promise<SavedPrompt[]>)(location, undefined, options);

const MiB = 1024 * 1024;
/** Bytes read from session files in one scan, cached bytes included; allotted to files newest first. */
const MAX_SCAN_BYTES = 64 * MiB;
/** Bytes of one session file read in one scan, from its start. */
const MAX_FILE_SCAN_BYTES = 16 * MiB;
/** Prompts a scan returns: the newest of its result order. */
const MAX_RETAINED_PROMPTS = 50_000;
/** UTF-8 bytes of the text of the prompts a scan returns. */
const MAX_RETAINED_BYTES = 32 * MiB;
/** Directory entries a scan enumerates, across the root and every project folder. */
const MAX_DIRECTORY_ENTRIES = 10_000;
/** Search-text characters (UTF-16 units) the picker tests in one event-loop turn, or one prompt when a single one is longer. */
const FILTER_STEP_CHARS = 1 * MiB;
const PARTIAL_NOTICE = ' · partial: history limit reached';

const header = (id: string) => ({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: `/work/${id}` });
const user = (id: string, timestamp: string, content: string) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'user', content },
});
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
const texts = (list: readonly SavedPrompt[]) => list.map((p) => p.text);
const iso = (ms: number) => new Date(ms).toISOString();
const BASE = Date.UTC(2026, 0, 1);
const DAY = 24 * 60 * 60 * 1000;
// An assistant line of about 512 KiB: skipped by the scan without being parsed, so it costs only reading.
const PADDING = line({
  type: 'message',
  id: 'pad',
  parentId: null,
  timestamp: '2026-01-01T00:00:00.000Z',
  message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(512 * 1024 - 200) }] },
});

let dir: string;
let counter = 0;
const freshRoot = async (name: string) => {
  const root = join(dir, `${name}-${counter++}`);
  await mkdir(root, { recursive: true });
  return root;
};
const age = async (file: string, days: number) => {
  const mtime = new Date(Date.now() - days * DAY);
  await utimes(file, mtime, mtime);
};
const resetProbe = () => {
  probe.bytes = 0;
  probe.bytesByPath = new Map();
  probe.opened = [];
  probe.stats = 0;
  probe.entries = 0;
  probe.dirsOpened = 0;
  probe.dirReads = 0;
  probe.dirsClosed = 0;
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prompt-search-budgets-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  probe.ghosts = new Map();
  probe.readGate = undefined;
  resetProbe();
});

describe('prompt-search budget constants', () => {
  it('exports the scan and retention budgets', () => {
    const exported = prompts as Record<string, unknown>;
    assert.equal(exported.MAX_SCAN_BYTES, MAX_SCAN_BYTES);
    assert.equal(exported.MAX_FILE_SCAN_BYTES, MAX_FILE_SCAN_BYTES);
    assert.equal(exported.MAX_RETAINED_PROMPTS, MAX_RETAINED_PROMPTS);
    assert.equal(exported.MAX_RETAINED_BYTES, MAX_RETAINED_BYTES);
    assert.equal(exported.MAX_DIRECTORY_ENTRIES, MAX_DIRECTORY_ENTRIES);
  });
});

describe('collectPrompts scan budget', () => {
  it('stops reading at the scan budget, allotting it to the newest sessions first', async () => {
    const root = await freshRoot('scan');
    // Seven sessions of about 11.5 MiB each; k = 0 is the newest. Five fit in the budget, the sixth only in part.
    for (let k = 0; k < 7; k++) {
      const body = [
        line(header(`s${k}`)),
        line(user('u1', iso(BASE - k * DAY), `first-${k}`)),
        ...Array.from({ length: 23 }, () => PADDING),
        line(user('u2', iso(BASE - k * DAY + 1000), `last-${k}`)),
      ].join('');
      const file = join(root, `s${k}.jsonl`);
      await writeFile(file, body);
      await age(file, k);
    }
    const scan = async () => {
      resetProbe();
      let truncated = 0;
      const found = new Set(texts(await collect({ root, grouped: false }, { onTruncated: () => void truncated++ })));
      return { found, truncated, bytes: probe.bytes, opened: [...probe.opened] };
    };

    for (const pass of ['first', 'cached']) {
      const { found, truncated, bytes, opened } = await scan();
      assert.ok(bytes <= MAX_SCAN_BYTES, `${pass} scan read ${bytes} bytes`);
      for (let k = 0; k < 5; k++) {
        assert.ok(found.has(`first-${k}`) && found.has(`last-${k}`), `${pass} scan: session ${k} is read in full`);
      }
      assert.ok(found.has('first-5'), `${pass} scan: the start of session 5 fits in the budget`);
      assert.ok(!found.has('last-5'), `${pass} scan: the end of session 5 is past the budget`);
      assert.ok(!found.has('first-6') && !found.has('last-6'), `${pass} scan: session 6 is past the budget`);
      assert.ok(!opened.includes(join(root, 's6.jsonl')), `${pass} scan: session 6 is not opened`);
      assert.ok(truncated > 0, `${pass} scan reports that results are partial`);
    }
  });

  it('reads at most the per-file budget from one session file and still reads the others', async () => {
    const root = await freshRoot('per-file');
    const big = join(root, 'big.jsonl');
    await writeFile(
      big,
      [
        line(header('big')),
        line(user('u1', iso(BASE), 'early-big')),
        ...Array.from({ length: 34 }, () => PADDING),
        line(user('u2', iso(BASE + 1000), 'late-big')),
        'y'.repeat(3 * MiB),
      ].join(''),
    );
    const other = join(root, 'other.jsonl');
    await writeFile(other, line(header('other')) + line(user('u1', iso(BASE - DAY), 'other-prompt')));
    await age(big, 0);
    await age(other, 1);
    let truncated = 0;

    const found = texts(await collect({ root, grouped: false }, { onTruncated: () => void truncated++ }));

    assert.deepEqual(found, ['early-big', 'other-prompt']);
    const read = probe.bytesByPath.get(big) ?? 0;
    assert.ok(read <= MAX_FILE_SCAN_BYTES, `read ${read} bytes of the large file`);
    assert.ok(truncated > 0, 'reports that results are partial');
  });

  it('reads at most the per-file budget of a large file without a newline', async () => {
    const root = await freshRoot('no-newline');
    const blob = join(root, 'blob.jsonl');
    await writeFile(blob, 'z'.repeat(20 * MiB));
    const other = join(root, 'other.jsonl');
    await writeFile(other, line(header('other')) + line(user('u1', iso(BASE), 'other-prompt')));
    await age(blob, 0);
    await age(other, 1);
    let truncated = 0;

    const found = texts(await collect({ root, grouped: false }, { onTruncated: () => void truncated++ }));

    assert.deepEqual(found, ['other-prompt']);
    const read = probe.bytesByPath.get(blob) ?? 0;
    assert.ok(read <= MAX_FILE_SCAN_BYTES, `read ${read} bytes of the file without a newline`);
    assert.ok(truncated > 0, 'reports that results are partial');
  });

  it('does not report partial results when every budget holds', async () => {
    const root = await freshRoot('small');
    await writeFile(join(root, 's.jsonl'), line(header('s')) + line(user('u1', iso(BASE), 'only')));
    let truncated = 0;

    assert.deepEqual(texts(await collect({ root, grouped: false }, { onTruncated: () => void truncated++ })), ['only']);
    assert.equal(truncated, 0);
  });
});

describe('collectPrompts retained budgets', () => {
  it('returns at most the newest 50000 prompts, in every progress update too', async () => {
    const root = await freshRoot('records');
    const total = MAX_RETAINED_PROMPTS + 10;
    const lines = [line(header('s'))];
    for (let i = 0; i < total; i++) lines.push(line(user(`u${i}`, iso(BASE + i * 1000), `p${i}`)));
    await writeFile(join(root, 's.jsonl'), lines.join(''));
    let truncated = 0;
    const updates: number[] = [];

    const found = await collect(
      { root, grouped: false },
      { onTruncated: () => void truncated++, onPrompts: (list) => void updates.push(list.length) },
    );

    assert.equal(found.length, MAX_RETAINED_PROMPTS);
    assert.equal(found[0].text, `p${total - 1}`);
    assert.equal(found.at(-1)?.text, `p${total - MAX_RETAINED_PROMPTS}`);
    for (const length of updates) assert.ok(length <= MAX_RETAINED_PROMPTS, `a progress update held ${length} prompts`);
    assert.ok(truncated > 0, 'reports that results are partial');
  });

  it('returns the newest prompts whose text fits in 32 MiB of UTF-8', async () => {
    const root = await freshRoot('bytes');
    // Three-byte characters: a budget counted in UTF-16 units would admit every prompt.
    const body = '漢'.repeat(340_000);
    const all: { text: string; timestamp: string }[] = [];
    for (let f = 0; f < 4; f++) {
      const lines = [line(header(`s${f}`))];
      for (let i = 0; i < 10; i++) {
        const n = f * 10 + i;
        const entry = { text: `${String(n).padStart(4, '0')}${body}`, timestamp: iso(BASE + n * 1000) };
        all.push(entry);
        lines.push(line(user(`u${i}`, entry.timestamp, entry.text)));
      }
      const file = join(root, `s${f}.jsonl`);
      await writeFile(file, lines.join(''));
      await age(file, 3 - f);
    }
    all.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    const expected: string[] = [];
    let bytes = 0;
    for (const p of all) {
      bytes += Buffer.byteLength(p.text);
      if (bytes > MAX_RETAINED_BYTES) break;
      expected.push(p.text.slice(0, 4));
    }
    assert.ok(expected.length < all.length, 'precondition: the fixture exceeds the byte budget');
    let truncated = 0;

    const found = await collect({ root, grouped: false }, { onTruncated: () => void truncated++ });

    assert.deepEqual(
      found.map((p) => p.text.slice(0, 4)),
      expected,
    );
    assert.ok(truncated > 0, 'reports that results are partial');
  });
});

describe('collectPrompts directory enumeration budget', () => {
  it('enumerates at most 10000 entries of a session directory', async () => {
    const root = await freshRoot('flat');
    await writeFile(join(root, 'real.jsonl'), line(header('r')) + line(user('u1', iso(BASE), 'real')));
    probe.ghosts.set(root, 2 * MAX_DIRECTORY_ENTRIES);
    let truncated = 0;

    await collect({ root, grouped: false }, { onTruncated: () => void truncated++ });

    assert.ok(probe.entries <= MAX_DIRECTORY_ENTRIES, `enumerated ${probe.entries} entries`);
    assert.ok(probe.stats <= MAX_DIRECTORY_ENTRIES, `stat'ed ${probe.stats} paths`);
    assert.ok(truncated > 0, 'reports that results are partial');
  });

  it('enumerates at most 10000 entries across all project folders', async () => {
    const root = await freshRoot('grouped');
    for (const folder of ['--a--', '--b--', '--c--']) {
      await mkdir(join(root, folder));
      probe.ghosts.set(join(root, folder), 6_000);
    }
    let truncated = 0;

    await collect({ root, grouped: true }, { onTruncated: () => void truncated++ });

    assert.ok(probe.entries <= MAX_DIRECTORY_ENTRIES, `enumerated ${probe.entries} entries`);
    assert.ok(probe.stats <= MAX_DIRECTORY_ENTRIES, `stat'ed ${probe.stats} paths`);
    assert.ok(truncated > 0, 'reports that results are partial');
  });
});

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const noKeys = { matches: () => false };
const ESCAPE = '\x1b';
const cancelKey = { matches: (data: string, id: string) => id === 'tui.select.cancel' && data === ESCAPE };
const saved = (text: string, i: number): SavedPrompt => ({
  text,
  timestamp: iso(BASE - i * 1000),
  cwd: '/work/p',
  sessionId: 's',
  sessionFile: '/sessions/s.jsonl',
});

// The options this contract adds to the picker; cast so the file loads against the current signatures.
type PartialPicker = {
  render(width: number): string[];
  handleInput(data: string): void;
  setPrompts(next: readonly SavedPrompt[], complete: boolean, partial?: boolean): void;
};
const picker = (options: { prompts: SavedPrompt[]; partial?: boolean; query?: string; schedule?: (task: () => void) => void }) =>
  (createPromptPicker as unknown as (o: Record<string, unknown>) => PartialPicker)({
    query: '',
    tui: { requestRender: () => {} },
    theme: plainTheme,
    keybindings: noKeys,
    done: () => {},
    ...options,
  });

describe('prompt picker partial results', () => {
  it('shows the partial-results notice in the title', () => {
    const list = [saved('a', 0)];
    assert.ok(picker({ prompts: list, partial: true }).render(200)[0].endsWith(PARTIAL_NOTICE));

    const updated = picker({ prompts: [] });
    assert.ok(!updated.render(200)[0].includes(PARTIAL_NOTICE));
    updated.setPrompts(list, true, true);
    assert.ok(updated.render(200)[0].endsWith(PARTIAL_NOTICE));
    updated.setPrompts(list, true, false);
    assert.ok(!updated.render(200)[0].includes(PARTIAL_NOTICE));
  });

  it('shows the notice when /prompts lists a history over a budget', async () => {
    const agentDir = join(await freshRoot('agent'), 'agent');
    (globalThis as Record<string, unknown>).__budgetAgentDir = agentDir;
    const folder = join(agentDir, 'sessions', '--a--');
    await mkdir(folder, { recursive: true });
    const lines = [line(header('s'))];
    for (let i = 0; i < MAX_RETAINED_PROMPTS + 10; i++) lines.push(line(user(`u${i}`, iso(BASE + i * 1000), `p${i}`)));
    await writeFile(join(folder, 's.jsonl'), lines.join(''));

    const registered = captureRegistrations<{ command: { handler: (args: string, ctx: unknown) => Promise<void> } }>();
    promptSearch(fakePi({ ...registered.members, getSettings: () => rawSettings({}) }).pi);
    let component: PartialPicker | undefined;
    const ctx = {
      mode: 'tui',
      hasUI: true,
      cwd: '/work/a',
      sessionManager: { getSessionDir: () => folder },
      ui: {
        notify: () => {},
        setEditorText: () => {},
        custom: (factory: (...args: unknown[]) => PartialPicker) =>
          new Promise((resolve) => {
            component = factory({ requestRender: () => {} }, plainTheme, cancelKey, resolve);
          }),
      },
    };
    const running = registered.commands.get('prompts')!.handler('', ctx);
    const deadline = Date.now() + 10_000;
    const title = () => component?.render(200)[0] ?? '';
    const settled = () => /\(\d+\/\d+\)/.test(title()) && !/loading…|filtering…/.test(title());
    while (!settled() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const shown = title();
    component?.handleInput(ESCAPE);
    await running;

    assert.match(shown, /\(50000\/50000\)/);
    assert.ok(shown.endsWith(PARTIAL_NOTICE), JSON.stringify(shown));
  });
});

describe('prompt picker filter work per turn', () => {
  it('tests at most 1 MiB of search text, or one prompt, per event-loop turn', () => {
    // Texts within the search cap, each matched by nine terms near its end: about 600 Ki of charged work per prompt,
    // so a second prompt would take a turn past the step.
    const long = 60_000;
    const terms = Array.from({ length: 9 }, (_, i) => `k${i}`);
    assert.ok(
      long * (1 + terms.length) * 2 > FILTER_STEP_CHARS && long * (1 + terms.length) < FILTER_STEP_CHARS,
      'precondition: one prompt per turn',
    );
    const queue: (() => void)[] = [];
    const list = Array.from({ length: 5 }, (_, i) => saved(`${i} ${'a'.repeat(long)} ${terms.join(' ')}`, i));
    filterCalls.count = 0;
    const p = picker({ prompts: list, query: terms.join(' '), schedule: (task) => void queue.push(task) });

    const perTurn = [filterCalls.count];
    while (queue.length > 0) {
      assert.ok(perTurn.length < 100, 'the picker keeps scheduling work');
      filterCalls.count = 0;
      queue.shift()!();
      perTurn.push(filterCalls.count);
    }

    for (const [turn, calls] of perTurn.entries()) assert.ok(calls <= 1, `turn ${turn} tested ${calls} prompts`);
    assert.match(p.render(200)[0], /\(5\/5\)/);
  });
});

// Bounded by wall time: the scan's directory reads complete on libuv's thread pool.
async function until(condition: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(condition(), `timed out waiting until ${what}`);
}

describe('collectPrompts listing abort', () => {
  for (const grouped of [false, true]) {
    it(`stops reading a directory being listed and closes it when aborted (${grouped ? 'grouped' : 'flat'})`, async () => {
      const root = await freshRoot('listing-abort');
      const listed = grouped ? join(root, '--a--') : root;
      if (grouped) await mkdir(listed);
      probe.ghosts.set(listed, 5_000);
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      // Holds the 20th entry read of the listed directory; reads of the grouped root are not held.
      let readsOfListed = 0;
      let heldAt = 0;
      probe.readGate = (read) => {
        if (grouped && probe.dirsOpened < 2) return undefined;
        if (++readsOfListed !== 20) return undefined;
        heldAt = read;
        return held;
      };
      const controller = new AbortController();

      const scan = collect({ root, grouped }, { signal: controller.signal });
      await until(() => heldAt > 0, 'the listing is held at an entry read');
      controller.abort();
      release();

      await assert.rejects(scan, { name: 'AbortError' });
      assert.equal(probe.dirReads, heldAt, `${probe.dirReads - heldAt} entries were read after the abort`);
      assert.equal(probe.dirsClosed, probe.dirsOpened, 'every directory handle is closed');
      probe.readGate = undefined;
      probe.ghosts = new Map();
      await writeFile(join(listed, 'after.jsonl'), line(header('after')) + line(user('u1', iso(BASE), 'after abort')));
      assert.deepEqual(texts(await collect({ root, grouped })), ['after abort'], 'the next scan runs');
    });
  }
});

describe('collectPrompts warm rescan of a rewritten file', () => {
  /** A session of `pads` padding lines between a first and a last prompt, with the first prompt's text `first`. */
  const session = (id: string, first: string, pads: number) =>
    [
      line(header(id)),
      line(user('u1', iso(BASE), first)),
      ...Array.from({ length: pads }, () => PADDING),
      line(user('u2', iso(BASE + 1000), `last-${id}`)),
    ].join('');
  const later = async (file: string) => {
    const mtime = new Date(Date.now() + 60_000);
    await utimes(file, mtime, mtime);
  };

  it('reads a rewritten file at most once', async () => {
    const root = await freshRoot('rewrite-once');
    const file = join(root, 's.jsonl');
    await writeFile(file, session('s', 'first-lower', 6));
    assert.deepEqual(texts(await collect({ root, grouped: false })), ['last-s', 'first-lower']);
    // Same length, so the cached prefix is checked rather than the file being reparsed outright.
    await writeFile(file, session('s', 'FIRST-UPPER', 6) + line(user('u3', iso(BASE + 2000), 'appended')));
    await later(file);
    resetProbe();

    assert.deepEqual(texts(await collect({ root, grouped: false })), ['appended', 'last-s', 'FIRST-UPPER']);
    const size = Buffer.byteLength(session('s', 'FIRST-UPPER', 6)) + Buffer.byteLength(line(user('u3', iso(BASE + 2000), 'appended')));
    const read = probe.bytesByPath.get(file) ?? 0;
    assert.ok(read <= size, `read ${read} bytes of a ${size}-byte file`);
  });

  it('keeps a warm rescan of rewritten files within the per-file and scan budgets', async () => {
    const root = await freshRoot('rewrite-budget');
    // Four files of about 17 MiB: each is read up to the per-file budget, which together fill the scan budget.
    const files = Array.from({ length: 4 }, (_, k) => join(root, `s${k}.jsonl`));
    for (const [k, file] of files.entries()) {
      await writeFile(file, session(`s${k}`, `first-lower-${k}`, 34));
      await age(file, k);
    }
    await collect({ root, grouped: false });
    for (const [k, file] of files.entries()) {
      await writeFile(file, session(`s${k}`, `FIRST-UPPER-${k}`, 34));
      await later(file);
    }
    resetProbe();

    const found = texts(await collect({ root, grouped: false }));

    for (let k = 0; k < 4; k++)
      assert.ok(found.includes(`FIRST-UPPER-${k}`) && !found.includes(`first-lower-${k}`), `session ${k} is reparsed`);
    for (const file of files) {
      const read = probe.bytesByPath.get(file) ?? 0;
      assert.ok(read <= MAX_FILE_SCAN_BYTES, `read ${read} bytes of ${file}`);
    }
    assert.ok(probe.bytes <= MAX_SCAN_BYTES, `the scan read ${probe.bytes} bytes`);
  });
});

describe('collectPrompts cache retention', () => {
  it('keeps only the newest files within the retained budgets cached between scans', async () => {
    const root = await freshRoot('cache-retention');
    // Three sessions of 30,000 prompts, k = 0 the newest: only the newest fits in MAX_RETAINED_PROMPTS on its own.
    const files = Array.from({ length: 3 }, (_, k) => join(root, `s${k}.jsonl`));
    for (const [k, file] of files.entries()) {
      const lines = [line(header(`s${k}`))];
      for (let i = 0; i < 30_000; i++) lines.push(line(user(`u${i}`, iso(BASE - k * DAY + i * 1000), `p${k}-${i}`)));
      await writeFile(file, lines.join(''));
      await age(file, k + 1);
    }

    const first = texts(await collect({ root, grouped: false }));
    assert.equal(first.length, MAX_RETAINED_PROMPTS);
    resetProbe();
    const second = texts(await collect({ root, grouped: false }));

    assert.deepEqual(second, first, 'evicting a file from the cache does not change the result');
    assert.ok(!probe.opened.includes(files[0]), 'the newest session is served from the cache');
    assert.ok(probe.opened.includes(files[1]) && probe.opened.includes(files[2]), 'the older sessions were not kept in the cache');

    await appendFile(files[0], line(user('new', iso(BASE + DAY), 'appended')));
    await age(files[0], 0);
    resetProbe();
    const third = texts(await collect({ root, grouped: false }));

    assert.equal(third[0], 'appended');
    assert.equal(third.length, MAX_RETAINED_PROMPTS);
    const size = (await stat(files[0])).size;
    const read = probe.bytesByPath.get(files[0]) ?? 0;
    assert.ok(read <= size, `read ${read} bytes of the ${size}-byte newest session`);
    assert.ok(probe.opened.includes(files[1]) && probe.opened.includes(files[2]), 'the older sessions are still not cached');
  });

  it('does not cache a single file over the retained prompt budget', async () => {
    const root = await freshRoot('cache-oversized');
    const file = join(root, 's.jsonl');
    const lines = [line(header('s'))];
    for (let i = 0; i < MAX_RETAINED_PROMPTS + 10; i++) lines.push(line(user(`u${i}`, iso(BASE + i * 1000), `p${i}`)));
    await writeFile(file, lines.join(''));

    const first = texts(await collect({ root, grouped: false }));
    resetProbe();
    const second = texts(await collect({ root, grouped: false }));

    assert.deepEqual(second, first);
    assert.ok(probe.opened.includes(file), 'the oversized session is reparsed rather than cached');
  });
});

describe('collectPrompts incremental retention fold', () => {
  const FILES = 12;
  const PER_FILE = 10_000;
  const DUPLICATES = 3_000;
  const name = (f: number) => `s${String(f).padStart(2, '0')}.jsonl`;
  // Prompt i of file f: timestamps interleave across files; every 100th prompt shares one timestamp across all files.
  const stamp = (f: number, i: number) => iso(BASE + (i % 100 === 0 ? i * FILES : i * FILES + f) * 1000);

  /** The fixture's prompts per file, in written order; the last file starts with fork copies of the first's prompts. */
  const fixture = () =>
    Array.from({ length: FILES }, (_, f) =>
      Array.from({ length: PER_FILE }, (_, i) =>
        f === FILES - 1 && i < DUPLICATES ? { text: `p0-${i}`, timestamp: stamp(0, i) } : { text: `p${f}-${i}`, timestamp: stamp(f, i) },
      ),
    );

  /** The retention prefix computed from the fixture alone: newest first, ties by file path, duplicates dropped. */
  const expected = (root: string) => {
    const all = fixture().flatMap((prompts, f) => prompts.map((p) => ({ ...p, sessionFile: join(root, name(f)) })));
    all.sort(
      (a, b) =>
        (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0) ||
        (a.sessionFile < b.sessionFile ? -1 : a.sessionFile > b.sessionFile ? 1 : 0),
    );
    const seen = new Set<string>();
    const unique = all.filter((p) => {
      const key = `${p.timestamp}\0${p.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return unique.slice(0, MAX_RETAINED_PROMPTS).map((p) => `${p.text}@${p.sessionFile}`);
  };

  /** Records the length of every array sorted while `work` runs, however the scan sorts. */
  async function sortedLengths<T>(work: () => Promise<T>): Promise<{ result: T; lengths: number[] }> {
    const lengths: number[] = [];
    const { sort, toSorted } = Array.prototype;
    Array.prototype.sort = function (this: unknown[], compare?: (a: unknown, b: unknown) => number) {
      lengths.push(this.length);
      return sort.call(this, compare);
    } as typeof sort;
    Array.prototype.toSorted = function (this: unknown[], compare?: (a: unknown, b: unknown) => number) {
      lengths.push(this.length);
      return toSorted.call(this, compare);
    } as typeof toSorted;
    try {
      return { result: await work(), lengths };
    } finally {
      Object.assign(Array.prototype, { sort, toSorted });
    }
  }

  it('folds files into a bounded retained list that equals the full retention prefix', async () => {
    const root = await freshRoot('fold');
    for (const [f, prompts] of fixture().entries()) {
      const file = join(root, name(f));
      await writeFile(file, line(header(`s${f}`)) + prompts.map((p, i) => line(user(`u${i}`, p.timestamp, p.text))).join(''));
      await age(file, (f * 7) % FILES);
    }
    const want = expected(root);
    const shown = (list: readonly SavedPrompt[]) => list.map((p) => `${p.text}@${p.sessionFile}`);
    let truncated = 0;
    const snapshots: SavedPrompt[][] = [];

    const { result, lengths } = await sortedLengths(() =>
      collect({ root, grouped: false }, { onTruncated: () => void truncated++, onPrompts: (list) => void snapshots.push(list) }),
    );

    assert.deepEqual(shown(result), want);
    assert.ok(truncated > 0, 'reports that results are partial');
    const bound = 2 * MAX_RETAINED_PROMPTS + PER_FILE;
    const largest = Math.max(0, ...lengths);
    assert.ok(largest <= bound, `a sort handled ${largest} prompts; the bound is ${bound}`);
    for (const snapshot of snapshots) {
      assert.ok(snapshot.length <= MAX_RETAINED_PROMPTS, `a progress update held ${snapshot.length} prompts`);
      const keys = shown(snapshot);
      assert.equal(new Set(snapshot.map((p) => `${p.timestamp}\0${p.text}`)).size, keys.length, 'a progress update repeats a prompt');
      for (let i = 1; i < snapshot.length; i++) {
        const [a, b] = [snapshot[i - 1], snapshot[i]];
        assert.ok(
          a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.sessionFile <= b.sessionFile),
          `update out of order at ${i}`,
        );
      }
    }
    const last = snapshots.at(-1);
    if (last) {
      // A prompt the final result cuts was cut against newer prompts that every later fold keeps, so the last update
      // holds no prompt older than the result's oldest unless the result is not full.
      const oldest = result.at(-1)!;
      const wanted = new Set(want);
      const cut = shown(last).filter((key, i) => !wanted.has(key) && last[i].timestamp > oldest.timestamp);
      assert.deepEqual(cut, [], 'the last update holds a prompt newer than the result that the result lacks');
    }

    assert.deepEqual(shown(await collect({ root, grouped: false })), want, 'a repeat scan returns the same prompts');
  });
});
