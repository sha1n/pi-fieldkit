import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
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
export const getAgentDir = () => globalThis.__agentDir;
export const parseSkillBlock = () => null;
`);
// Observes how prompts.ts reads session files: which it opens, how many are open at once, how many bytes it reads,
// and lets a test hold the opening of chosen files until it releases them.
type FsProbe = {
  opened: string[];
  open: number;
  peak: number;
  bytes: number;
  gate?: (path: string) => Promise<void> | undefined;
  /** Directories listed (by readdir or opendir, once per directory) and files stat'ed, in call order. */
  metadata: string[];
  metaGate?: (path: string) => Promise<void> | undefined;
  /** Holds a file handle's close, the last I/O on a session file. */
  closeGate?: Promise<void>;
  closing: number;
};
const fsProbe: FsProbe = { opened: [], open: 0, peak: 0, bytes: 0, metadata: [], closing: 0 };
Object.assign(globalThis, { __scanProbe: fsProbe });
const PROBED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
const probe = globalThis.__scanProbe;
const meta = async (path) => { probe.metadata.push(String(path)); await probe.metaGate?.(String(path)); };
export async function readdir(path, ...rest) { await meta(path); return fs.readdir(path, ...rest); }
export async function opendir(path, ...rest) { await meta(path); return fs.opendir(path, ...rest); }
export async function stat(path, ...rest) { await meta(path); return fs.stat(path, ...rest); }
export async function open(path, ...rest) {
  probe.opened.push(String(path));
  await probe.gate?.(String(path));
  probe.open++;
  probe.peak = Math.max(probe.peak, probe.open);
  let handle;
  try { handle = await fs.open(path, ...rest); } catch (error) { probe.open--; throw error; }
  const read = handle.read.bind(handle);
  handle.read = async (...args) => { const result = await read(...args); probe.bytes += result.bytesRead; return result; };
  const close = handle.close.bind(handle);
  let closed = false;
  handle.close = async () => { probe.closing++; await probe.closeGate; if (!closed) { closed = true; probe.open--; } return close(); };
  return handle;
}
`);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/extensions/prompt-search/prompts.ts')) {
      return { url: PROBED_FS, shortCircuit: true };
    }
    if (specifier === '@earendil-works/pi-tui') return { url: PI_TUI, shortCircuit: true };
    if (specifier === '@earendil-works/pi-coding-agent') return { url: PI_CODING_AGENT, shortCircuit: true };
    return next(specifier, context);
  },
});

const { collectPrompts } = await import('../extensions/prompt-search/prompts.ts');
const { default: promptSearch } = await import('../extensions/prompt-search/index.ts');

type SavedPrompt = Awaited<ReturnType<typeof collectPrompts>>[number];

const DAY = 24 * 60 * 60 * 1000;
const KEYS = { enter: '\r', escape: '\x1b' } as const;
const BINDINGS: Record<string, string> = { 'tui.select.confirm': KEYS.enter, 'tui.select.cancel': KEYS.escape };
const keybindings = { matches: (data: string, id: string) => BINDINGS[id] === data };
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

const header = (id: string, cwd = '/work/a') => ({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd });
const user = (id: string, timestamp: string, content: unknown) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'user', content, timestamp: Date.parse(timestamp) },
});
const assistant = (id: string, timestamp: string, text: string) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const jsonl = (...entries: unknown[]) => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
const texts = (prompts: readonly SavedPrompt[]) => prompts.map((p) => p.text);

let dir: string;
let counter = 0;
const freshRoot = async (name: string) => {
  const root = join(dir, `${name}-${counter++}`);
  await mkdir(root, { recursive: true });
  return root;
};

async function setMtime(file: string, ageDays: number) {
  const mtime = new Date(Date.now() - ageDays * DAY);
  await utimes(file, mtime, mtime);
}

// Bounded by wall time, not event-loop turns: the scan's file I/O completes on libuv's thread pool, which a busy
// machine can delay for many turns.
async function until(condition: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.ok(condition(), `timed out waiting until ${what}`);
}

// A gate still held when a test fails would leave its scan pending and block every later scan behind it.
const holds: (() => void)[] = [];
function hold() {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  holds.push(release);
  return { held, release };
}
const releaseHolds = () => {
  for (const release of holds.splice(0)) release();
};

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve));
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prompt-search-scan-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  releaseHolds();
  fsProbe.gate = undefined;
  fsProbe.metaGate = undefined;
  fsProbe.closeGate = undefined;
});

describe('collectPrompts progress', () => {
  it('reports the newest sessions while an older one is still being read', async () => {
    const root = await freshRoot('progress');
    await writeFile(join(root, 'new.jsonl'), jsonl(header('n'), user('u1', '2026-01-05T00:00:00.000Z', 'newest')));
    await writeFile(join(root, 'old.jsonl'), jsonl(header('o'), user('u1', '2026-01-01T00:00:00.000Z', 'oldest')));
    await setMtime(join(root, 'new.jsonl'), 0);
    await setMtime(join(root, 'old.jsonl'), 5);
    const { held, release } = hold();
    fsProbe.gate = (path) => (path.endsWith('old.jsonl') ? held : undefined);
    const updates: string[][] = [];

    const scan = collectPrompts({ root, grouped: false }, undefined, { onPrompts: (p: SavedPrompt[]) => updates.push(texts(p)) });
    await until(() => updates.length > 0, 'the first prompts are reported');
    assert.deepEqual(updates, [['newest']]);
    release();

    assert.deepEqual(texts(await scan), ['newest', 'oldest']);
  });

  it('orders prompts with equal timestamps by session file, whatever the modification times', async () => {
    const root = await freshRoot('ties');
    await writeFile(join(root, 'a.jsonl'), jsonl(header('a'), user('u1', '2026-01-01T00:00:00.000Z', 'from a')));
    await writeFile(join(root, 'b.jsonl'), jsonl(header('b'), user('u1', '2026-01-01T00:00:00.000Z', 'from b')));
    await setMtime(join(root, 'a.jsonl'), 1);
    await setMtime(join(root, 'b.jsonl'), 0);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['from a', 'from b']);
  });

  it('runs one scan at a time, so overlapping scans stay within 32 open files', async () => {
    const roots = [await freshRoot('overlap'), await freshRoot('overlap')];
    for (const root of roots) {
      for (let i = 0; i < 40; i++) {
        await writeFile(join(root, `s${i}.jsonl`), jsonl(header(`s${i}`), user('u1', '2026-01-01T00:00:00.000Z', `p${i}`)));
      }
    }
    fsProbe.peak = 0;

    const results = await Promise.all(roots.map((root) => collectPrompts({ root, grouped: false })));

    assert.deepEqual(
      results.map((r: SavedPrompt[]) => r.length),
      [40, 40],
    );
    assert.ok(fsProbe.peak <= 32, `expected at most 32 open session files, saw ${fsProbe.peak}`);
  });

  it('stops opening files once aborted, and rejects', async () => {
    const root = await freshRoot('abort');
    for (let i = 0; i < 40; i++) {
      await writeFile(join(root, `s${i}.jsonl`), jsonl(header(`s${i}`), user('u1', '2026-01-01T00:00:00.000Z', `p${i}`)));
    }
    const { held, release } = hold();
    fsProbe.gate = () => held;
    fsProbe.opened = [];
    const controller = new AbortController();

    const scan = collectPrompts({ root, grouped: false }, undefined, { signal: controller.signal });
    await until(() => fsProbe.opened.length === 32, '32 files are being opened');
    controller.abort();
    release();

    await assert.rejects(scan, { name: 'AbortError' });
    assert.equal(fsProbe.opened.length, 32);
  });
});

describe('collectPrompts cancellation and failures', () => {
  it('stops listing folders and keeps the cache when aborted while enumerating', async () => {
    const cachedRoot = await freshRoot('kept');
    await writeFile(join(cachedRoot, 's.jsonl'), jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'kept')));
    await collectPrompts({ root: cachedRoot, grouped: false });
    const root = await freshRoot('enumerate');
    for (let i = 0; i < 40; i++) {
      await mkdir(join(root, `--p${i}--`));
      await writeFile(join(root, `--p${i}--`, 's.jsonl'), jsonl(header(`s${i}`), user('u1', '2026-01-01T00:00:00.000Z', `p${i}`)));
    }
    const { held, release } = hold();
    fsProbe.metaGate = (path) => (path === root ? undefined : held);
    fsProbe.metadata = [];
    fsProbe.opened = [];
    const controller = new AbortController();

    const scan = collectPrompts({ root, grouped: true }, undefined, { signal: controller.signal });
    await until(() => fsProbe.metadata.length === 33, 'the first 32 folders are being listed');
    controller.abort();
    release();

    await assert.rejects(scan, { name: 'AbortError' });
    assert.equal(fsProbe.metadata.length, 33);
    assert.deepEqual(fsProbe.opened, []);
    assert.deepEqual(texts(await collectPrompts({ root: cachedRoot, grouped: false })), ['kept']);
    assert.deepEqual(fsProbe.opened, [], 'the cached session was not evicted');
  });

  it("rejects when aborted during the last file's final I/O", async () => {
    const root = await freshRoot('abort-last');
    await writeFile(join(root, 's.jsonl'), jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'only')));
    const { held, release } = hold();
    fsProbe.closeGate = held;
    fsProbe.closing = 0;
    const controller = new AbortController();

    const scan = collectPrompts({ root, grouped: false }, undefined, { signal: controller.signal });
    await until(() => fsProbe.closing === 1, 'the only file is being closed');
    controller.abort();
    release();

    await assert.rejects(scan, { name: 'AbortError' });
  });

  it('rejects with the error a progress callback throws, and lets the next scan run', async () => {
    const root = await freshRoot('callback');
    for (let i = 0; i < 40; i++) {
      await writeFile(join(root, `s${i}.jsonl`), jsonl(header(`s${i}`), user('u1', '2026-01-01T00:00:00.000Z', `p${i}`)));
    }
    const { held, release } = hold();
    fsProbe.gate = () => (fsProbe.opened.length === 1 ? undefined : held);
    fsProbe.opened = [];
    const failure = new Error('render failed');
    let calls = 0;
    let called = () => {};
    const firstCall = new Promise<void>((resolve) => (called = resolve));

    const scan = collectPrompts({ root, grouped: false }, undefined, {
      onPrompts: () => {
        calls++;
        called();
        throw failure;
      },
    });
    await firstCall;
    const openedBeforeFailure = fsProbe.opened.length;
    release();

    await assert.rejects(scan, failure);
    assert.equal(calls, 1);
    assert.equal(fsProbe.opened.length, openedBeforeFailure, 'no further session files are opened');
    assert.equal((await collectPrompts({ root, grouped: false })).length, 40);
  });
});

describe('collectPrompts cache validity', () => {
  it('reads an appended file at most once per scan', async () => {
    const root = await freshRoot('resume');
    const file = join(root, 's.jsonl');
    const entries: unknown[] = [header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'first')];
    for (let i = 0; i < 100; i++) entries.push(assistant(`a${i}`, '2026-01-01T00:00:01.000Z', 'x'.repeat(2000)));
    await writeFile(file, jsonl(...entries));
    await collectPrompts({ root, grouped: false });
    const appended = jsonl(user('u2', '2026-01-02T00:00:00.000Z', 'second'));
    await appendFile(file, appended);
    fsProbe.bytes = 0;

    const prompts = await collectPrompts({ root, grouped: false });

    assert.deepEqual(texts(prompts), ['second', 'first']);
    // Verifying that the cached prefix is unchanged reads it, so the bound is one read of the whole file, not two.
    const size = Buffer.byteLength(jsonl(...entries)) + Buffer.byteLength(appended);
    assert.ok(fsProbe.bytes <= size + 1024, `expected each byte read at most once, read ${fsProbe.bytes} of ${size}`);
  });

  it('reparses a file rewritten to a larger size whose earlier lines changed', async () => {
    const root = await freshRoot('rewrite-larger');
    const file = join(root, 's.jsonl');
    await writeFile(file, jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'alpha')));
    await collectPrompts({ root, grouped: false });
    await writeFile(
      file,
      jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'bravo'), user('u2', '2026-01-02T00:00:00.000Z', 'later')),
    );
    await setMtime(file, -1);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['later', 'bravo']);
  });

  it('reparses a file rewritten to the same size', async () => {
    const root = await freshRoot('rewrite-same');
    const file = join(root, 's.jsonl');
    await writeFile(file, jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'alpha')));
    await collectPrompts({ root, grouped: false });
    await writeFile(file, jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'bravo')));
    await setMtime(file, -1);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['bravo']);
  });

  it('forgets files that fell out of the lookback', async () => {
    const root = await freshRoot('evict');
    await writeFile(join(root, 'a.jsonl'), jsonl(header('a'), user('u1', '2026-01-02T00:00:00.000Z', 'a')));
    await writeFile(join(root, 'b.jsonl'), jsonl(header('b'), user('u1', '2026-01-01T00:00:00.000Z', 'b')));
    await setMtime(join(root, 'a.jsonl'), 0);
    await setMtime(join(root, 'b.jsonl'), 1);
    await collectPrompts({ root, grouped: false });
    await collectPrompts({ root, grouped: false }, { maxSessions: 1, maxDays: null });
    fsProbe.opened = [];

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['a', 'b']);
    assert.deepEqual(fsProbe.opened, [join(root, 'b.jsonl')]);
  });

  it('waits for a partly written last line to be completed', async () => {
    const root = await freshRoot('partial');
    const file = join(root, 's.jsonl');
    const second = JSON.stringify(user('u2', '2026-01-02T00:00:00.000Z', 'second'));
    await writeFile(file, jsonl(header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'first')) + second);
    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['first']);
    await appendFile(file, '\n');
    fsProbe.bytes = 0;

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['second', 'first']);
    assert.ok(fsProbe.bytes <= Buffer.byteLength(second) + 1 + 1024, `expected only the last line, read ${fsProbe.bytes}`);
  });

  it('decodes a multi-byte character split between two reads', async () => {
    const root = await freshRoot('utf8');
    const file = join(root, 's.jsonl');
    const text = '漢😀é'.repeat(20000);
    // Pads the header until the 64 KiB read boundary falls inside a character.
    let content = '';
    for (let pad = 0; pad < 4; pad++) {
      content = jsonl(header('s', `/work/${'p'.repeat(pad)}`), user('u1', '2026-01-01T00:00:00.000Z', text));
      if ((Buffer.from(content)[64 * 1024] & 0xc0) === 0x80) break;
    }
    assert.equal(Buffer.from(content)[64 * 1024] & 0xc0, 0x80);
    await writeFile(file, content);

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), [text]);
  });

  it('reads user prompts written with spaces around the JSON separators', async () => {
    const root = await freshRoot('spaced');
    const spaced = (entry: unknown) => JSON.stringify(entry, null, 1).replace(/\n\s*/g, ' ');
    const fake = assistant('a1', '2026-01-03T00:00:00.000Z', '{"role" : "user"}');
    await writeFile(
      join(root, 's.jsonl'),
      `${[header('s'), user('u1', '2026-01-01T00:00:00.000Z', 'spaced'), fake].map(spaced).join('\n')}\n`,
    );

    assert.deepEqual(texts(await collectPrompts({ root, grouped: false })), ['spaced']);
  });
});

describe('/prompts while the scan runs', () => {
  type Picker = { render(width: number): string[]; handleInput(data: string): void };
  let agentDir: string;

  function setup() {
    const registered = captureRegistrations<{ command: { handler: (args: string, ctx: unknown) => Promise<void> } }>();
    const { commands } = registered;
    promptSearch(fakePi({ ...registered.members, getSettings: () => rawSettings({}) }).pi);
    const state = { component: undefined as Picker | undefined, renders: 0, closed: 0, notes: [] as string[], editorTexts: [] as string[] };
    const ctx = {
      mode: 'tui',
      hasUI: true,
      cwd: '/work/a',
      sessionManager: { getSessionDir: () => join(agentDir, 'sessions', '--a--') },
      ui: {
        notify: (message: string) => void state.notes.push(message),
        setEditorText: (text: string) => void state.editorTexts.push(text),
        custom: (factory: (...args: unknown[]) => any) =>
          new Promise((resolve) => {
            const done = (value: unknown) => {
              state.closed++;
              resolve(value);
            };
            state.component = factory({ requestRender: () => void state.renders++ }, plainTheme, keybindings, done);
          }),
      },
    };
    const lines = () => (state.component?.render(120) ?? []).join('\n');
    return { state, run: () => commands.get('prompts')!.handler('', ctx), lines };
  }

  before(async () => {
    agentDir = join(dir, 'agent');
    (globalThis as Record<string, unknown>).__agentDir = agentDir;
    const sessions = join(agentDir, 'sessions');
    await mkdir(join(sessions, '--a--'), { recursive: true });
    await mkdir(join(sessions, '--b--'), { recursive: true });
    await writeFile(join(sessions, '--a--/new.jsonl'), jsonl(header('n'), user('u1', '2026-01-05T00:00:00.000Z', 'newest')));
    await writeFile(join(sessions, '--b--/old.jsonl'), jsonl(header('o'), user('u1', '2026-01-01T00:00:00.000Z', 'oldest')));
    await setMtime(join(sessions, '--a--/new.jsonl'), 0);
    await setMtime(join(sessions, '--b--/old.jsonl'), 5);
  });

  it('lists the newest prompts while an older session is still being read', async () => {
    const { held, release } = hold();
    fsProbe.gate = (path) => (path.endsWith('old.jsonl') ? held : undefined);
    const { state, run, lines } = setup();

    const running = run();
    await until(() => /newest/.test(lines()), 'the newest prompt is listed');
    assert.match(lines(), /loading/i);
    assert.doesNotMatch(lines(), /oldest/);
    release();
    await until(() => /oldest/.test(lines()) && !/loading/i.test(lines()), 'the scan completes');
    state.component!.handleInput(KEYS.enter);
    await running;

    assert.deepEqual(state.editorTexts, ['newest']);
  });

  it('stops the scan and ignores its results once the picker is dismissed', async () => {
    const { held, release } = hold();
    fsProbe.gate = () => held;
    fsProbe.opened = [];
    // A changed modification time makes the scan reopen the files cached by the previous test.
    const sessions = join(agentDir, 'sessions');
    await setMtime(join(sessions, '--a--/new.jsonl'), 0.5);
    await setMtime(join(sessions, '--b--/old.jsonl'), 5.5);
    const { state, run } = setup();

    const running = run();
    await until(() => fsProbe.opened.length > 0, 'a session file is being opened');
    state.component!.handleInput(KEYS.escape);
    await running;
    const renders = state.renders;
    release();
    await settle();

    assert.equal(state.closed, 1);
    assert.equal(state.renders, renders);
    assert.deepEqual(state.notes, []);
    assert.deepEqual(state.editorTexts, []);
  });
});
