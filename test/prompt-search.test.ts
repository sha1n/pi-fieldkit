import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';

process.env.TZ = 'UTC';

const module = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;

// pi provides these packages at runtime; tests run without pi installed.
const PI_TUI = module(`
// Models the real Input's cursor: setValue keeps it in place, typed text goes in at the cursor.
export class Input {
  constructor() { this.value = ''; this.cursor = 0; this.focused = false; }
  getValue() { return this.value; }
  setValue(value) { this.value = value; this.cursor = Math.min(this.cursor, value.length); }
  handleInput(data) {
    if (data === '\\x7f') {
      if (this.cursor > 0) {
        this.value = this.value.slice(0, this.cursor - 1) + this.value.slice(this.cursor);
        this.cursor--;
      }
    } else if (!data.startsWith('\\x1b') && data >= ' ') {
      this.value = this.value.slice(0, this.cursor) + data + this.value.slice(this.cursor);
      this.cursor += data.length;
    }
  }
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
export function parseSkillBlock(text) {
  const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\\n([\\s\\S]*?)\\n<\\/skill>(?:\\n\\n([\\s\\S]+))?$/);
  if (!match) return null;
  return { name: match[1], location: match[2], content: match[3], userMessage: match[4]?.trim() || undefined };
}
`);
// Observes how prompts.ts reads session files: how many are open at once, and lets a test fail chosen reads.
type FsProbe = { open: number; peak: number; fail?: (path: string) => NodeJS.ErrnoException | undefined };
const fsProbe: FsProbe = { open: 0, peak: 0 };
Object.assign(globalThis, { __fsProbe: fsProbe });
const PROBED_FS = module(`
import * as fs from 'node:fs/promises';
export * from 'node:fs/promises';
export default fs.default;
const probe = globalThis.__fsProbe;
const begin = (path) => {
  const error = probe.fail?.(String(path));
  if (error) throw error;
  probe.open++;
  probe.peak = Math.max(probe.peak, probe.open);
};
export async function readFile(path, ...rest) {
  begin(path);
  try { return await fs.readFile(path, ...rest); } finally { probe.open--; }
}
export async function open(path, ...rest) {
  begin(path);
  let handle;
  try { handle = await fs.open(path, ...rest); } catch (error) { probe.open--; throw error; }
  const close = handle.close.bind(handle);
  let closed = false;
  handle.close = async () => { if (!closed) { closed = true; probe.open--; } return close(); };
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

const { collectPrompts, filterPrompts, promptRow, sessionsLocation } = await import('../extensions/prompt-search/prompts.ts');
const { createPromptPicker } = await import('../extensions/prompt-search/picker.ts');
const { default: promptSearch } = await import('../extensions/prompt-search/index.ts');

type SavedPrompt = Awaited<ReturnType<typeof collectPrompts>>[number];

const KEYS = { up: '\x1b[A', down: '\x1b[B', enter: '\r', escape: '\x1b', backspace: '\x7f' } as const;
const BINDINGS: Record<string, string> = {
  'tui.select.up': KEYS.up,
  'tui.select.down': KEYS.down,
  'tui.select.confirm': KEYS.enter,
  'tui.select.cancel': KEYS.escape,
};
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
const assistant = (id: string, timestamp: string, text: string) => ({
  type: 'message',
  id,
  parentId: null,
  timestamp,
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const jsonl = (...entries: unknown[]) => `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;

function prompt(overrides: Partial<SavedPrompt>): SavedPrompt {
  return {
    text: 'a prompt',
    timestamp: '2026-01-01T00:00:00.000Z',
    cwd: '/work/project',
    sessionId: 's1',
    sessionFile: '/sessions/s1.jsonl',
    ...overrides,
  };
}

let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prompt-search-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeSessions(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

describe('sessionsLocation', () => {
  it('searches every project folder when the session lives in the agent sessions directory', () => {
    assert.deepEqual(sessionsLocation('/home/u/.pi/agent/sessions/--work-project--', '/home/u/.pi/agent'), {
      root: '/home/u/.pi/agent/sessions',
      grouped: true,
    });
  });

  it('searches every project folder when the session is not persisted', () => {
    assert.deepEqual(sessionsLocation('', '/home/u/.pi/agent'), {
      root: '/home/u/.pi/agent/sessions',
      grouped: true,
    });
  });

  it('searches only the custom session directory otherwise', () => {
    assert.deepEqual(sessionsLocation('/custom/sessions', '/home/u/.pi/agent'), {
      root: '/custom/sessions',
      grouped: false,
    });
  });
});

describe('collectPrompts', () => {
  it('returns user prompts from every project folder, newest first', async () => {
    const root = join(dir, 'grouped');
    await writeSessions(root, {
      '--a--/2026-01-01_s1.jsonl': jsonl(
        header('s1', '/work/a'),
        user('u1', '2026-01-01T10:00:00.000Z', 'first in a'),
        assistant('a1', '2026-01-01T10:00:01.000Z', 'an answer'),
        user('u2', '2026-01-03T10:00:00.000Z', [{ type: 'text', text: 'second in a' }]),
      ),
      '--b--/2026-01-02_s2.jsonl': jsonl(header('s2', '/work/b'), user('u3', '2026-01-02T10:00:00.000Z', 'only in b')),
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => [p.text, p.cwd, p.sessionId]),
      [
        ['second in a', '/work/a', 's1'],
        ['only in b', '/work/b', 's2'],
        ['first in a', '/work/a', 's1'],
      ],
    );
    assert.equal(prompts[1].sessionFile, join(root, '--b--/2026-01-02_s2.jsonl'));
    assert.equal(prompts[1].timestamp, '2026-01-02T10:00:00.000Z');
  });

  it('skips subagent sessions nested below a project folder', async () => {
    const root = join(dir, 'nested');
    await writeSessions(root, {
      '--a--/s1.jsonl': jsonl(header('s1', '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', 'mine')),
      '--a--/s1/subagents/child.jsonl': jsonl(header('c1', '/work/a'), user('u2', '2026-01-02T10:00:00.000Z', 'from parent agent')),
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['mine'],
    );
  });

  it('reads session files directly in the root when not grouped', async () => {
    const root = join(dir, 'flat');
    await writeSessions(root, {
      's1.jsonl': jsonl(header('s1', '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', 'flat prompt')),
      '--b--/s2.jsonl': jsonl(header('s2', '/work/b'), user('u2', '2026-01-02T10:00:00.000Z', 'not in this directory')),
    });

    const prompts = await collectPrompts({ root, grouped: false });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['flat prompt'],
    );
  });

  it('joins text parts, drops images, and skips prompts without text', async () => {
    const root = join(dir, 'parts');
    await writeSessions(root, {
      '--a--/s1.jsonl': jsonl(
        header('s1', '/work/a'),
        user('u1', '2026-01-01T10:00:00.000Z', [
          { type: 'text', text: 'line one' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'text', text: 'line two' },
        ]),
        user('u2', '2026-01-02T10:00:00.000Z', [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }]),
        user('u3', '2026-01-03T10:00:00.000Z', '   '),
      ),
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['line one\nline two'],
    );
  });

  it('restores skill invocations to the command the user typed', async () => {
    const root = join(dir, 'skills');
    const skill = (args?: string) =>
      `<skill name="pdf-tools" location="/skills/pdf-tools/SKILL.md">\nLong instructions.\n</skill>${args ? `\n\n${args}` : ''}`;
    await writeSessions(root, {
      '--a--/s1.jsonl': jsonl(
        header('s1', '/work/a'),
        user('u1', '2026-01-01T10:00:00.000Z', skill()),
        user('u2', '2026-01-02T10:00:00.000Z', [{ type: 'text', text: skill('extract report.pdf') }]),
      ),
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['/skill:pdf-tools extract report.pdf', '/skill:pdf-tools'],
    );
  });

  it('lists a prompt copied into a forked session once', async () => {
    const root = join(dir, 'forks');
    const original = user('u1', '2026-01-01T10:00:00.000Z', 'shared prompt');
    await writeSessions(root, {
      '--a--/s1.jsonl': jsonl(header('s1', '/work/a'), original),
      '--a--/s2.jsonl': jsonl(header('s2', '/work/a'), original, user('u2', '2026-01-02T10:00:00.000Z', 'after the fork')),
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['after the fork', 'shared prompt'],
    );
  });

  it('skips malformed lines and files that do not start with a session header', async () => {
    const root = join(dir, 'malformed');
    await writeSessions(root, {
      '--a--/s1.jsonl': `${JSON.stringify(header('s1', '/work/a'))}\n{not json\n${JSON.stringify(user('u1', '2026-01-01T10:00:00.000Z', 'kept'))}\n`,
      '--a--/s2.jsonl': jsonl(user('u2', '2026-01-02T10:00:00.000Z', 'no header')),
      '--a--/notes.txt': 'not a session',
    });

    const prompts = await collectPrompts({ root, grouped: true });

    assert.deepEqual(
      prompts.map((p: SavedPrompt) => p.text),
      ['kept'],
    );
  });

  it('returns nothing when the root does not exist', async () => {
    assert.deepEqual(await collectPrompts({ root: join(dir, 'missing'), grouped: true }), []);
  });

  describe('reading session files', () => {
    const errno = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code, path });
    const many = async (name: string, count: number) => {
      const root = join(dir, name);
      const files: Record<string, string> = {};
      for (let i = 0; i < count; i++) {
        const id = `s${String(i).padStart(3, '0')}`;
        files[`--a--/${id}.jsonl`] = jsonl(header(id, '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', `prompt ${id}`));
      }
      await writeSessions(root, files);
      return root;
    };

    afterEach(() => {
      fsProbe.fail = undefined;
    });

    it('keeps at most 32 session files open at once', async () => {
      const root = await many('bounded', 200);
      fsProbe.peak = 0;

      const prompts = await collectPrompts({ root, grouped: true });

      assert.equal(prompts.length, 200);
      assert.ok(fsProbe.peak > 0, 'session files are read through node:fs/promises');
      assert.ok(fsProbe.peak <= 32, `expected at most 32 open session files, saw ${fsProbe.peak}`);
    });

    it('skips a session file deleted before it is read', async () => {
      const root = await many('vanished', 3);
      fsProbe.fail = (path) => (path.endsWith('s001.jsonl') ? errno('ENOENT', path) : undefined);

      const prompts = await collectPrompts({ root, grouped: true });

      assert.deepEqual(prompts.map((p: SavedPrompt) => p.text).sort(), ['prompt s000', 'prompt s002']);
    });

    it('rejects instead of silently omitting a session file it could not read', async () => {
      const root = await many('unreadable', 3);
      fsProbe.fail = (path) => (path.endsWith('s001.jsonl') ? errno('EMFILE', path) : undefined);

      await assert.rejects(collectPrompts({ root, grouped: true }), { code: 'EMFILE' });
    });
  });
});

describe('filterPrompts', () => {
  const prompts = [
    prompt({ text: 'Fix the footer layout', cwd: '/work/pi-fieldkits' }),
    prompt({ text: 'Publish the package', cwd: '/work/pi-fieldkits' }),
    prompt({ text: 'Fix the login flow', cwd: '/work/alpine' }),
  ];

  it('returns every prompt for a blank query', () => {
    assert.deepEqual(filterPrompts(prompts, '  '), prompts);
  });

  it('keeps prompts that contain every term, ignoring case', () => {
    assert.deepEqual(filterPrompts(prompts, 'fix FOOTER'), [prompts[0]]);
  });

  it('matches terms against the working directory too', () => {
    assert.deepEqual(filterPrompts(prompts, 'fix alpine'), [prompts[2]]);
  });
});

describe('promptRow', () => {
  it('formats the local time, the project folder, and the prompt on one line', () => {
    const row = promptRow(
      prompt({ text: 'first line\n\n  second\tline', timestamp: '2026-03-04T05:06:07.000Z', cwd: '/work/pi-fieldkits' }),
    );

    assert.deepEqual(row, { when: '2026-03-04 05:06', project: 'pi-fieldkits', text: 'first line second line' });
  });

  it('strips terminal control characters', () => {
    const row = promptRow(prompt({ text: 'evil\x1b]8;;https://x\x07text', cwd: '/work/a\x1b[31mb' }));

    assert.equal(row.text, 'evil]8;;https://xtext');
    assert.equal(row.project, 'a[31mb');
  });

  it('shows a placeholder project for sessions without a working directory', () => {
    assert.equal(promptRow(prompt({ cwd: '' })).project, '?');
  });
});

describe('createPromptPicker', () => {
  const prompts = [
    prompt({ text: 'newest about footer', timestamp: '2026-01-03T00:00:00.000Z' }),
    prompt({ text: 'middle about login', timestamp: '2026-01-02T00:00:00.000Z' }),
    prompt({ text: 'oldest about footer', timestamp: '2026-01-01T00:00:00.000Z' }),
  ];

  function picker(options: { query?: string; prompts?: SavedPrompt[] } = {}) {
    const results: (SavedPrompt | undefined)[] = [];
    let renders = 0;
    const component = createPromptPicker({
      prompts: options.prompts ?? prompts,
      query: options.query ?? '',
      tui: { requestRender: () => void renders++ },
      theme: plainTheme,
      keybindings,
      done: (result: SavedPrompt | undefined) => void results.push(result),
    });
    const listed = () =>
      component
        .render(120)
        .map((line: string) => /(newest|middle|oldest) about/.exec(line)?.[1])
        .filter((name: string | undefined) => name !== undefined);
    return { component, results, listed, renders: () => renders };
  }

  it('lists every prompt for an empty query', () => {
    const { listed } = picker();
    assert.deepEqual(listed(), ['newest', 'middle', 'oldest']);
  });

  it('starts filtered by the initial query and shows it in the input', () => {
    const { component, listed } = picker({ query: 'footer' });
    assert.deepEqual(listed(), ['newest', 'oldest']);
    assert.ok(component.render(120).some((line: string) => line.includes('> footer')));
  });

  it('extends the initial query with typed text', () => {
    const { component, listed } = picker({ query: 'about f' });
    for (const key of 'ooter') component.handleInput(key);
    assert.ok(component.render(120).some((line: string) => line.includes('> about footer')));
    assert.deepEqual(listed(), ['newest', 'oldest']);
  });

  it('filters as the user types and re-renders', () => {
    const { component, listed, renders } = picker();
    for (const key of 'login') component.handleInput(key);
    assert.deepEqual(listed(), ['middle']);
    assert.ok(renders() > 0);
    component.handleInput(KEYS.backspace);
    component.handleInput(KEYS.backspace);
    component.handleInput(KEYS.backspace);
    component.handleInput(KEYS.backspace);
    component.handleInput(KEYS.backspace);
    assert.deepEqual(listed(), ['newest', 'middle', 'oldest']);
  });

  it('confirms the selected prompt', () => {
    const { component, results } = picker();
    component.handleInput(KEYS.down);
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [prompts[1]]);
  });

  it('wraps the selection around the list', () => {
    const { component, results } = picker();
    component.handleInput(KEYS.up);
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [prompts[2]]);
  });

  it('selects the first match again after the filter changes', () => {
    const { component, results } = picker();
    component.handleInput(KEYS.down);
    component.handleInput(KEYS.down);
    for (const key of 'footer') component.handleInput(key);
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, [prompts[0]]);
  });

  it('cancels without a result', () => {
    const { component, results } = picker();
    component.handleInput(KEYS.escape);
    assert.deepEqual(results, [undefined]);
  });

  it('ignores confirm when nothing matches and says so', () => {
    const { component, results } = picker({ query: 'nothing-matches-this' });
    component.handleInput(KEYS.enter);
    assert.deepEqual(results, []);
    assert.ok(component.render(120).some((line: string) => line.includes('No matching prompts')));
  });

  it('shows at most ten prompts at a time', () => {
    const many = Array.from({ length: 25 }, (_, i) => prompt({ text: `newest about item ${i}` }));
    const { listed } = picker({ prompts: many });
    assert.equal(listed().length, 10);
  });

  it('keeps every rendered line within the width', () => {
    const { component } = picker();
    for (const line of component.render(20)) assert.ok(line.length <= 20, line);
  });
});

describe('/prompts command', () => {
  type Command = { description: string; handler: (args: string, ctx: unknown) => Promise<void> };
  type Shortcut = { description: string; handler: (ctx: unknown) => Promise<void> | void };

  function setup(options: { mode?: string; sessionDir: string; answer?: (component: any) => void; settings?: Record<string, unknown> }) {
    const registered = captureRegistrations<{ command: Command; shortcut: Shortcut }>();
    const { commands, shortcuts } = registered;
    const registrations: string[] = [];
    const state = { settings: options.settings ?? {} };
    const fake = fakePi({
      ...registered.members,
      registerShortcut: (key, shortcut) => {
        registrations.push(key);
        registered.members.registerShortcut(key, shortcut);
      },
      getSettings: () => rawSettings(structuredClone(state.settings)),
    });
    promptSearch(fake.pi);
    const notes: [string, string][] = [];
    const editorTexts: string[] = [];
    const uiEvents: string[] = [];
    let customCalls = 0;
    const customOptions: unknown[] = [];
    const ctx = {
      mode: options.mode ?? 'tui',
      hasUI: options.mode !== 'print',
      cwd: '/work/a',
      sessionManager: { getSessionDir: () => options.sessionDir },
      ui: {
        notify: (message: string, level: string) => void notes.push([message, level]),
        setEditorText: (text: string) => {
          editorTexts.push(text);
          uiEvents.push('setEditorText');
        },
        custom: (factory: (...args: unknown[]) => any, customOption?: unknown) =>
          new Promise((resolve) => {
            customCalls++;
            customOptions.push(customOption);
            const tui = { requestRender: () => void uiEvents.push('requestRender') };
            const component = factory(tui, plainTheme, keybindings, resolve);
            // The picker opens before the session files are read; answer once they have loaded.
            void loaded(component).then(() => options.answer?.(component));
          }),
      },
    };
    const startSession = async () => {
      await fake.emitPartial('session_start', {}, ctx);
    };
    return {
      commands,
      shortcuts,
      registrations,
      state,
      ctx,
      notes,
      editorTexts,
      uiEvents,
      startSession,
      customCalls: () => customCalls,
      customOptions,
    };
  }

  async function loaded(component: any) {
    const loading = () => component.render(120).some((line: string) => /loading/i.test(line));
    // Bounded by wall time, not event-loop turns: the scan's file I/O completes on libuv's thread pool.
    const deadline = Date.now() + 5_000;
    while (loading() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
  }

  let agentDir: string;

  before(async () => {
    agentDir = join(dir, 'agent');
    (globalThis as Record<string, unknown>).__agentDir = agentDir;
    await writeSessions(join(agentDir, 'sessions'), {
      '--a--/s1.jsonl': jsonl(header('s1', '/work/a'), user('u1', '2026-01-01T10:00:00.000Z', 'Fix the footer\nwith details')),
      '--b--/s2.jsonl': jsonl(header('s2', '/work/b'), user('u2', '2026-01-02T10:00:00.000Z', 'Publish the package')),
    });
  });

  it('registers /prompts', () => {
    const { commands } = setup({ sessionDir: '' });
    assert.ok(commands.get('prompts')?.description);
  });

  it('binds ctrl+alt+r, not ctrl+r, to the picker with an empty query by default', async () => {
    const rendered: string[][] = [];
    const { shortcuts, ctx, editorTexts, notes, startSession } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => {
        rendered.push(component.render(120));
        component.handleInput(KEYS.enter);
      },
    });

    await startSession();
    assert.deepEqual([...shortcuts.keys()], ['ctrl+alt+r']);
    assert.equal(shortcuts.has('ctrl+r'), false, 'ctrl+r is left to pi');
    assert.ok(shortcuts.get('ctrl+alt+r')?.description);
    await shortcuts.get('ctrl+alt+r')!.handler(ctx);

    assert.ok(rendered[0].some((line) => line.includes('(2/2)')));
    assert.deepEqual(editorTexts, ['Publish the package']);
    assert.deepEqual(notes, []);
  });

  function assertBlockedOnQuestion(options: unknown) {
    const blocked = (options as { blocked?: { kind?: unknown; message?: unknown } } | undefined)?.blocked;
    assert.equal(blocked?.kind, 'question', 'the picker reports pi as blocked on a question');
    assert.equal(typeof blocked?.message, 'string');
    const message = blocked!.message as string;
    assert.match(message, /prompt/i, 'the message names the picker');
    assert.doesNotMatch(message, /[\r\n]/, 'the message is a single line');
    assert.ok(message.trim().length > 0 && message.length <= 80, 'the message is short');
  }

  it('reports pi as blocked on a question while the picker opened by /prompts waits', async () => {
    const { commands, ctx, customOptions } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => component.handleInput(KEYS.escape),
    });

    await commands.get('prompts')!.handler('', ctx);

    assert.equal(customOptions.length, 1);
    assertBlockedOnQuestion(customOptions[0]);
  });

  it('reports pi as blocked on a question while the picker opened by the shortcut waits', async () => {
    const { shortcuts, ctx, customOptions, startSession } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => component.handleInput(KEYS.escape),
    });

    await startSession();
    await shortcuts.get('ctrl+alt+r')!.handler(ctx);

    assert.equal(customOptions.length, 1);
    assertBlockedOnQuestion(customOptions[0]);
  });

  it('binds the configured key instead of ctrl+alt+r', async () => {
    const { shortcuts, startSession } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      settings: { promptSearch: { shortcut: 'alt+p' } },
    });

    await startSession();

    assert.deepEqual([...shortcuts.keys()], ['alt+p']);
  });

  it('binds every key of a configured list', async () => {
    const { shortcuts, ctx, editorTexts, startSession } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      settings: { promptSearch: { shortcut: ['ctrl+r', 'f2'] } },
      answer: (component) => component.handleInput(KEYS.enter),
    });

    await startSession();
    assert.deepEqual([...shortcuts.keys()], ['ctrl+r', 'f2']);
    await shortcuts.get('f2')!.handler(ctx);

    assert.deepEqual(editorTexts, ['Publish the package']);
  });

  for (const shortcut of [null, []]) {
    it(`binds no key when the shortcut is ${JSON.stringify(shortcut)}`, async () => {
      const { shortcuts, notes, startSession } = setup({
        sessionDir: join(agentDir, 'sessions', '--a--'),
        settings: { promptSearch: { shortcut } },
      });

      await startSession();

      assert.equal(shortcuts.size, 0);
      assert.deepEqual(notes, []);
    });
  }

  for (const shortcut of [5, '', '  ', ['ctrl+r', 7], ['f2', '']]) {
    it(`warns about the shortcut ${JSON.stringify(shortcut)} and binds the default`, async () => {
      const { shortcuts, notes, startSession } = setup({
        sessionDir: join(agentDir, 'sessions', '--a--'),
        settings: { promptSearch: { shortcut } },
      });

      await startSession();

      assert.deepEqual([...shortcuts.keys()], ['ctrl+alt+r']);
      assert.deepEqual(notes, [['Setting promptSearch.shortcut must be a key, a list of keys, or null; using the default.', 'warning']]);
    });
  }

  it('warns about unknown settings and a promptSearch value that is not an object', async () => {
    const unknown = setup({ sessionDir: '', settings: { promptSearch: { shortcut: 'f2', color: 'red' } } });
    await unknown.startSession();
    assert.deepEqual([...unknown.shortcuts.keys()], ['f2']);
    assert.deepEqual(unknown.notes, [['Unknown setting promptSearch.color. Known settings: shortcut, maxSessions, maxDays.', 'warning']]);

    const notObject = setup({ sessionDir: '', settings: { promptSearch: 'f2' } });
    await notObject.startSession();
    assert.deepEqual([...notObject.shortcuts.keys()], ['ctrl+alt+r']);
    assert.deepEqual(notObject.notes, [['Setting promptSearch must be an object; using the defaults.', 'warning']]);
  });

  it('applies a changed shortcut at the next session start, leaving the old key inert', async () => {
    const { shortcuts, registrations, state, ctx, customCalls, startSession } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      settings: { promptSearch: { shortcut: 'f2' } },
      answer: (component) => component.handleInput(KEYS.escape),
    });

    await startSession();
    state.settings = { promptSearch: { shortcut: ['f3', 'f2'] } };
    await startSession();
    state.settings = { promptSearch: { shortcut: 'f3' } };
    await startSession();

    assert.deepEqual(registrations, ['f2', 'f3']);
    await shortcuts.get('f2')!.handler(ctx);
    assert.equal(customCalls(), 0);
    await shortcuts.get('f3')!.handler(ctx);
    assert.equal(customCalls(), 1);
  });

  it('puts the chosen prompt into the editor without control characters, keeping its line breaks and tabs', async () => {
    const sessionDir = join(dir, 'hostile-sessions');
    const text = 'a\x1b]0;x\x07b\x1b[31mc\x9b2Jd\x85e\rf\x7fg\th\nline2';
    await writeSessions(sessionDir, { 's.jsonl': jsonl(header('s9', '/work/h'), user('u9', '2026-01-03T10:00:00.000Z', text)) });
    const { commands, ctx, editorTexts } = setup({ sessionDir, answer: (component) => component.handleInput(KEYS.enter) });

    await commands.get('prompts')!.handler('', ctx);

    assert.deepEqual(editorTexts, ['a]0;xb[31mc2Jdefg\th\nline2']);
  });

  it('warns about an unknown setting without the control characters or line breaks in its key', async () => {
    const key = 'k\x1b]0;x\x07\x1b[31m\x9b2J\x85\r\x7f\nz';
    const { notes, startSession } = setup({ sessionDir: '', settings: { promptSearch: { [key]: 1 } } });

    await startSession();

    assert.equal(notes.length, 1);
    assert.doesNotMatch(notes[0]![0], /[\u0000-\u001f\u007f-\u009f]/);
  });

  it('puts the chosen prompt from any project into the editor', async () => {
    const { commands, ctx, editorTexts } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => component.handleInput(KEYS.enter),
    });

    await commands.get('prompts')!.handler('footer', ctx);

    assert.deepEqual(editorTexts, ['Fix the footer\nwith details']);
  });

  it('redraws after putting the chosen prompt into the editor', async () => {
    const { commands, ctx, uiEvents } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => component.handleInput(KEYS.enter),
    });

    await commands.get('prompts')!.handler('', ctx);

    assert.deepEqual(uiEvents.slice(uiEvents.indexOf('setEditorText')), ['setEditorText', 'requestRender']);
  });

  it('leaves the editor alone when the picker is cancelled', async () => {
    const { commands, ctx, editorTexts } = setup({
      sessionDir: join(agentDir, 'sessions', '--a--'),
      answer: (component) => component.handleInput(KEYS.escape),
    });

    await commands.get('prompts')!.handler('', ctx);

    assert.deepEqual(editorTexts, []);
  });

  it('closes the picker and reports that there are no saved prompts', async () => {
    const { commands, ctx, notes, editorTexts } = setup({ sessionDir: join(dir, 'empty-custom-dir') });

    await commands.get('prompts')!.handler('', ctx);

    assert.deepEqual(editorTexts, []);
    assert.deepEqual(notes, [['No saved prompts found', 'info']]);
  });

  it('requires interactive mode', async () => {
    const { commands, ctx, notes, customCalls } = setup({ mode: 'rpc', sessionDir: join(agentDir, 'sessions', '--a--') });

    await commands.get('prompts')!.handler('', ctx);

    assert.equal(customCalls(), 0);
    assert.deepEqual(notes, [['/prompts needs interactive mode', 'warning']]);
  });
});
