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
// Observes how prompts.ts touches the disk: which session files it opens, how many directory listings run at
// once, and lets a test hold every session-file read until it releases the gate.
type FsProbe = { reads: string[]; dirOpen: number; dirPeak: number; gate?: Promise<void> };
const fsProbe: FsProbe = { reads: [], dirOpen: 0, dirPeak: 0 };
Object.assign(globalThis, { __fsProbe: fsProbe });
const PROBED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
const probe = globalThis.__fsProbe;
const read = async (path) => { probe.reads.push(String(path)); if (probe.gate) await probe.gate; };
const listing = async (call) => {
  probe.dirOpen++;
  probe.dirPeak = Math.max(probe.dirPeak, probe.dirOpen);
  await new Promise((resolve) => setImmediate(resolve));
  try { return await call(); } finally { probe.dirOpen--; }
};
export async function readFile(path, ...rest) { await read(path); return fs.readFile(path, ...rest); }
export async function open(path, ...rest) { await read(path); return fs.open(path, ...rest); }
export function readdir(path, ...rest) { return listing(() => fs.readdir(path, ...rest)); }
export function opendir(path, ...rest) { return listing(() => fs.opendir(path, ...rest)); }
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
const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { readSettings } = await import('../extensions/prompt-search/settings.ts');
const { default: promptSearch } = await import('../extensions/prompt-search/index.ts');

type SavedPrompt = Awaited<ReturnType<typeof collectPrompts>>[number];

const DAY = 24 * 60 * 60 * 1000;
const KEYS = { enter: '\r', escape: '\x1b' } as const;
const BINDINGS: Record<string, string> = { 'tui.select.confirm': KEYS.enter, 'tui.select.cancel': KEYS.escape };
const keybindings = { matches: (data: string, id: string) => BINDINGS[id] === data };
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

const header = (id: string, cwd: string) => ({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd });
const user = (id: string, timestamp: string, content: unknown) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'user', content, timestamp: Date.parse(timestamp) },
});
const jsonl = (...entries: unknown[]) => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prompt-search-history-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  releaseHolds();
  fsProbe.gate = undefined;
});

/** Writes one session per entry, each holding one prompt named after its file, modified `ageDays` ago. */
async function writeAged(root: string, sessions: Record<string, number>) {
  for (const [path, ageDays] of Object.entries(sessions)) {
    const file = join(root, path);
    await mkdir(join(file, '..'), { recursive: true });
    const id = path.replace(/\W/g, '');
    await writeFile(file, jsonl(header(id, '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', `prompt ${path}`)));
    const mtime = new Date(Date.now() - ageDays * DAY);
    await utimes(file, mtime, mtime);
  }
}

const texts = (prompts: readonly SavedPrompt[]) => prompts.map((p) => p.text).sort();
const readsUnder = (root: string) => fsProbe.reads.filter((path) => path.startsWith(root));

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

describe('readSettings lookback', () => {
  it('defaults to the 200 most recent sessions from the last 90 days', () => {
    const { settings, problems } = readSettings({});
    assert.deepEqual(settings, { shortcuts: ['ctrl+alt+r'], maxSessions: 200, maxDays: 90 });
    assert.deepEqual(problems, []);
  });

  it('keeps a settings file that only sets the shortcut working', () => {
    const { settings, problems } = readSettings({ promptSearch: { shortcut: 'f2' } });
    assert.deepEqual(settings, { shortcuts: ['f2'], maxSessions: 200, maxDays: 90 });
    assert.deepEqual(problems, []);
  });

  it('reads positive integers and null, which lifts the bound', () => {
    assert.deepEqual(readSettings({ promptSearch: { maxSessions: 5, maxDays: 7 } }).settings, {
      shortcuts: ['ctrl+alt+r'],
      maxSessions: 5,
      maxDays: 7,
    });
    assert.deepEqual(readSettings({ promptSearch: { maxSessions: null, maxDays: null } }).settings, {
      shortcuts: ['ctrl+alt+r'],
      maxSessions: null,
      maxDays: null,
    });
  });

  for (const key of ['maxSessions', 'maxDays'] as const) {
    for (const value of [0, -1, 1.5, '10', true, []]) {
      it(`warns about ${key} ${JSON.stringify(value)} and uses the default`, () => {
        const { settings, problems } = readSettings({ promptSearch: { [key]: value } });
        assert.deepEqual(settings, { shortcuts: ['ctrl+alt+r'], maxSessions: 200, maxDays: 90 });
        assert.deepEqual(problems, [`Setting promptSearch.${key} must be a positive integer or null; using the default.`]);
      });
    }
  }

  it('lists the lookback keys among the known settings', () => {
    assert.deepEqual(readSettings({ promptSearch: { color: 'red' } }).problems, [
      'Unknown setting promptSearch.color. Known settings: shortcut, maxSessions, maxDays.',
    ]);
  });
});

describe('collectPrompts lookback', () => {
  it('reads every session when no lookback is given', async () => {
    const root = join(dir, 'unbounded');
    await writeAged(root, { '--a--/old.jsonl': 400, '--a--/new.jsonl': 0 });

    assert.deepEqual(texts(await collectPrompts({ root, grouped: true })), ['prompt --a--/new.jsonl', 'prompt --a--/old.jsonl']);
  });

  it('opens only the most recently modified sessions, across every project folder', async () => {
    const root = join(dir, 'max-sessions');
    await writeAged(root, { '--a--/s1.jsonl': 3, '--b--/s2.jsonl': 1, '--a--/s3.jsonl': 2, '--c--/s4.jsonl': 4 });
    fsProbe.reads = [];

    const prompts = await collectPrompts({ root, grouped: true }, { maxSessions: 2, maxDays: null });

    assert.deepEqual(texts(prompts), ['prompt --a--/s3.jsonl', 'prompt --b--/s2.jsonl']);
    assert.deepEqual(readsUnder(root).sort(), [join(root, '--a--/s3.jsonl'), join(root, '--b--/s2.jsonl')]);
  });

  it('opens only sessions modified within the last maxDays days', async () => {
    const root = join(dir, 'max-days');
    await writeAged(root, { '--a--/recent.jsonl': 5, '--a--/stale.jsonl': 40, '--b--/older.jsonl': 100 });
    fsProbe.reads = [];

    const prompts = await collectPrompts({ root, grouped: true }, { maxSessions: null, maxDays: 30 });

    assert.deepEqual(texts(prompts), ['prompt --a--/recent.jsonl']);
    assert.deepEqual(readsUnder(root), [join(root, '--a--/recent.jsonl')]);
  });

  it('applies both bounds together', async () => {
    const root = join(dir, 'both');
    await writeAged(root, { 'a.jsonl': 1, 'b.jsonl': 2, 'c.jsonl': 4, 'd.jsonl': 50 });

    const prompts = await collectPrompts({ root, grouped: false }, { maxSessions: 2, maxDays: 30 });
    assert.deepEqual(texts(prompts), ['prompt a.jsonl', 'prompt b.jsonl']);

    const fewer = await collectPrompts({ root, grouped: false }, { maxSessions: 10, maxDays: 3 });
    assert.deepEqual(texts(fewer), ['prompt a.jsonl', 'prompt b.jsonl']);
  });

  it('lists at most 32 project folders at once', async () => {
    const root = join(dir, 'many-folders');
    const sessions: Record<string, number> = {};
    for (let i = 0; i < 100; i++) sessions[`--p${i}--/s.jsonl`] = 0;
    await writeAged(root, sessions);
    fsProbe.dirPeak = 0;

    const prompts = await collectPrompts({ root, grouped: true });

    assert.equal(prompts.length, 100);
    assert.ok(fsProbe.dirPeak > 0, 'folders are listed through node:fs/promises');
    assert.ok(fsProbe.dirPeak <= 32, `expected at most 32 folder listings at once, saw ${fsProbe.dirPeak}`);
  });
});

describe('collectPrompts cache', () => {
  it('does not reopen sessions that have not changed since the previous call', async () => {
    const root = join(dir, 'cache-unchanged');
    await writeAged(root, { '--a--/s1.jsonl': 0, '--b--/s2.jsonl': 0 });
    const first = await collectPrompts({ root, grouped: true });
    fsProbe.reads = [];

    const second = await collectPrompts({ root, grouped: true });

    assert.deepEqual(second, first);
    assert.deepEqual(readsUnder(root), []);
  });

  it('reopens only the session that grew, and includes its new prompts', async () => {
    const root = join(dir, 'cache-appended');
    await writeAged(root, { '--a--/s1.jsonl': 0, '--b--/s2.jsonl': 0 });
    await collectPrompts({ root, grouped: true });
    await appendFile(join(root, '--a--/s1.jsonl'), jsonl(user('u2', '2026-01-02T10:00:00.000Z', 'appended later')));
    fsProbe.reads = [];

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['appended later', 'prompt --a--/s1.jsonl', 'prompt --b--/s2.jsonl'],
    );
    assert.deepEqual(readsUnder(root), [join(root, '--a--/s1.jsonl')]);
  });

  it('rereads a session that was rewritten, dropping prompts it no longer holds', async () => {
    const root = join(dir, 'cache-rewritten');
    const file = join(root, 's1.jsonl');
    await mkdir(root, { recursive: true });
    await writeFile(file, jsonl(header('s1', '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', 'a long original prompt')));
    await collectPrompts({ root, grouped: false });
    await writeFile(file, jsonl(header('s1', '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', 'short')));
    const later = new Date(Date.now() + 5000);
    await utimes(file, later, later);

    const prompts = await collectPrompts({ root, grouped: false });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['short'],
    );
  });
});

describe('createPromptPicker while prompts load', () => {
  const prompt = (text: string, timestamp: string): SavedPrompt => ({
    text,
    timestamp,
    cwd: '/work/a',
    sessionId: 's1',
    sessionFile: '/sessions/s1.jsonl',
  });

  function picker(query = '') {
    const results: (SavedPrompt | undefined)[] = [];
    const component = createPromptPicker({
      prompts: [],
      loading: true,
      query,
      tui: { requestRender() {} },
      theme: plainTheme,
      keybindings,
      done: (result: SavedPrompt | undefined) => void results.push(result),
    });
    const lines = () => component.render(120).join('\n');
    return { component, results, lines };
  }

  it('says it is loading instead of reporting no matches', () => {
    const { lines } = picker();
    assert.match(lines(), /loading/i);
    assert.doesNotMatch(lines(), /No matching prompts/);
  });

  it('lists prompts as they arrive, filtered by the current query', () => {
    const { component, lines } = picker('footer');
    component.setPrompts([prompt('fix footer', '2026-01-02T00:00:00.000Z'), prompt('fix login', '2026-01-01T00:00:00.000Z')], false);
    assert.match(lines(), /fix footer/);
    assert.doesNotMatch(lines(), /fix login/);
    assert.match(lines(), /loading/i);

    component.setPrompts([prompt('fix footer', '2026-01-02T00:00:00.000Z')], true);
    assert.doesNotMatch(lines(), /loading/i);
  });

  it('confirms a prompt that arrived after the picker opened', () => {
    const { component, results } = picker();
    const arrived = prompt('arrived', '2026-01-01T00:00:00.000Z');
    component.setPrompts([arrived], true);
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [arrived]);
  });
});

describe('/prompts with a bounded history', () => {
  type Picker = { render(width: number): string[]; handleInput(data: string): void };
  let agentDir: string;

  function setup(settings: Record<string, unknown> = {}) {
    const registered = captureRegistrations<{ command: { handler: (args: string, ctx: unknown) => Promise<void> } }>();
    const fake = fakePi({ ...registered.members, getSettings: () => rawSettings(structuredClone(settings)) });
    promptSearch(fake.pi);
    const state = { component: undefined as Picker | undefined, renders: 0, notes: [] as [string, string][], editorTexts: [] as string[] };
    const ctx = {
      mode: 'tui',
      hasUI: true,
      cwd: '/work/a',
      sessionManager: { getSessionDir: () => join(agentDir, 'sessions', '--a--') },
      ui: {
        notify: (message: string, level: string) => void state.notes.push([message, level]),
        setEditorText: (text: string) => void state.editorTexts.push(text),
        custom: (factory: (...args: unknown[]) => any) =>
          new Promise((resolve) => {
            state.component = factory({ requestRender: () => void state.renders++ }, plainTheme, keybindings, resolve);
          }),
      },
    };
    const run = async (args = '') => {
      await fake.emitPartial('session_start', {}, ctx);
      return registered.commands.get('prompts')!.handler(args, ctx);
    };
    const lines = () => (state.component?.render(120) ?? []).join('\n');
    return { state, run, lines };
  }

  before(async () => {
    agentDir = join(dir, 'agent');
    (globalThis as Record<string, unknown>).__agentDir = agentDir;
    await writeAged(join(agentDir, 'sessions'), { '--a--/new.jsonl': 1, '--b--/mid.jsonl': 10, '--a--/old.jsonl': 120 });
  });

  it('opens the picker before the session files have been read', async () => {
    const { held, release } = hold();
    fsProbe.gate = held;
    const { state, run, lines } = setup();

    const running = run();
    await until(() => state.component !== undefined, 'the picker opens');
    assert.match(lines(), /loading/i);
    release();
    await until(() => /prompt --a--\/new\.jsonl/.test(lines()) && !/loading/i.test(lines()), 'the prompts arrive');
    assert.ok(state.renders > 0, 'the picker is redrawn when prompts arrive');
    state.component!.handleInput(KEYS.enter);
    await running;

    assert.deepEqual(state.editorTexts, ['prompt --a--/new.jsonl']);
  });

  it('skips sessions older than 90 days by default', async () => {
    const { state, run, lines } = setup();

    const running = run();
    await until(() => state.component !== undefined && !/loading/i.test(lines()), 'loading finishes');
    assert.match(lines(), /prompt --b--\/mid\.jsonl/);
    assert.doesNotMatch(lines(), /prompt --a--\/old\.jsonl/);
    state.component!.handleInput(KEYS.escape);
    await running;
  });

  it('applies the configured lookback', async () => {
    const { state, run, lines } = setup({ promptSearch: { maxSessions: 1, maxDays: null } });

    const running = run();
    await until(() => state.component !== undefined && !/loading/i.test(lines()), 'loading finishes');
    assert.match(lines(), /prompt --a--\/new\.jsonl/);
    assert.doesNotMatch(lines(), /prompt --b--\/mid\.jsonl/);
    state.component!.handleInput(KEYS.escape);
    await running;
  });

  it('searches the full history when both bounds are null', async () => {
    const { state, run, lines } = setup({ promptSearch: { maxSessions: null, maxDays: null } });

    const running = run();
    await until(() => state.component !== undefined && !/loading/i.test(lines()), 'loading finishes');
    assert.match(lines(), /prompt --a--\/old\.jsonl/);
    state.component!.handleInput(KEYS.escape);
    await running;
  });
});
