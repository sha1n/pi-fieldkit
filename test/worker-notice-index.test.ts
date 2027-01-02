import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ExtensionContext, ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';
import pasteExpand from '../extensions/paste-expand/index.ts';
import workerNotice from '../extensions/worker-notice/index.ts';
import { editorTui } from './helpers/editor-tui.ts';
import { fakePi } from './helpers/fake-pi.ts';
import { stub } from './helpers/stub.ts';
import { orcaNotice, orcaRepeatNotice, rexNotice } from './helpers/worker-notices.ts';

const REX = rexNotice();
const ENTER = '\r';
const KITTY_ENTER = '\x1b[13u';
const KITTY_ENTER_RELEASE = '\x1b[13;1:3u';
const KITTY_SHIFT_ENTER = '\x1b[13;2u';
const CTRL_S = '\x13';
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');
const microtask = () => Promise.resolve();

const initialKeybindings = getKeybindings();
afterEach(() => setKeybindings(initialKeybindings));

type Mode = ExtensionContext['mode'];

/** Loads `extensions` in order and returns their session start over pi-tui's real editor. */
function setup(...extensions: ((pi: ReturnType<typeof fakePi>['pi']) => void)[]) {
  const fake = fakePi();
  for (const extension of extensions) extension(fake.pi);
  const tui = editorTui();
  let registrations = 0;
  let editorReads = 0;
  const ui = stub<ExtensionUIContext>('ctx.ui', {
    onTerminalInput: (handler) => {
      registrations++;
      return tui.addInputListener(handler);
    },
    getEditorText: () => {
      editorReads++;
      return tui.access.getText();
    },
    setEditorText: tui.access.setText,
    notify() {},
  });
  const start = (mode: Mode = 'tui', reason: 'startup' | 'new' = 'startup') =>
    fake.emit('session_start', { reason }, stub<ExtensionContext>('ctx', { mode, hasUI: mode === 'tui' || mode === 'rpc', ui }));
  return { ...tui, fake, start, registrations: () => registrations, editorReads: () => editorReads };
}

describe('worker-notice registration', () => {
  it('adds one terminal input listener when a session starts in tui mode', async () => {
    const { start, registrations } = setup(workerNotice);
    assert.equal(registrations(), 0);
    await start();
    assert.equal(registrations(), 1);
  });

  it('adds one listener for each session', async () => {
    const { start, registrations } = setup(workerNotice);
    await start();
    await start('tui', 'new');
    assert.equal(registrations(), 2);
  });

  for (const mode of ['rpc', 'json', 'print'] as const) {
    it(`adds no listener in ${mode} mode`, async () => {
      const { start, registrations } = setup(workerNotice);
      await start(mode);
      assert.equal(registrations(), 0);
    });
  }
});

describe('worker-notice submit key', () => {
  for (const [name, key] of [
    ['a legacy Enter', ENTER],
    ['a Kitty-encoded Enter', KITTY_ENTER],
  ]) {
    it(`keeps the draft on ${name}`, async () => {
      const { editor, submitted, start, type, press } = setup(workerNotice);
      await start();
      type(`!echo hi${REX}`);
      press(key);
      await microtask();
      assert.deepEqual(submitted, [REX]);
      assert.equal(editor.getText(), '!echo hi');
    });
  }

  for (const [name, key, after] of [
    ['the release of a Kitty-encoded Enter', KITTY_ENTER_RELEASE, ''],
    ['Shift+Enter', KITTY_SHIFT_ENTER, '\n'],
    ['a letter', 'x', 'x'],
  ]) {
    it(`does nothing on ${name}`, async () => {
      const { editor, submitted, start, type, press, editorReads } = setup(workerNotice);
      await start();
      type(`draft${REX}`);
      press(key);
      await microtask();
      assert.equal(editorReads(), 0);
      assert.deepEqual(submitted, []);
      assert.equal(editor.getText(), `draft${REX}${after}`);
    });
  }

  it('honors a remapped submit key', async () => {
    const { editor, submitted, start, type, press, editorReads } = setup(workerNotice);
    await start();
    // Set after the session started, as pi replaces its keybindings on a reload.
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { 'tui.input.submit': 'ctrl+s', 'tui.input.newLine': 'enter' }));
    type(`draft${REX}`);
    press(ENTER);
    await microtask();
    assert.equal(editorReads(), 0);
    assert.deepEqual(submitted, []);
    press(CTRL_S);
    await microtask();
    assert.deepEqual(submitted, [REX]);
    assert.equal(editor.getText(), 'draft\n');
  });
});

describe('worker-notice with paste-expand', () => {
  for (const [order, extensions] of [
    ['before', [workerNotice, pasteExpand]],
    ['after', [pasteExpand, workerNotice]],
  ] as const) {
    it(`keeps an expanded paste in the draft when loaded ${order} paste-expand`, async () => {
      const { editor, submitted, start, type, press, registrations } = setup(...extensions);
      await start();
      assert.equal(registrations(), 2);
      type('see ');
      press(paste(lines(20)));
      press(paste(lines(20)));
      assert.equal(editor.getText(), `see ${lines(20)}`);
      type(`\n${orcaNotice()}\n`);
      press(ENTER);
      await microtask();
      assert.deepEqual(submitted, [orcaNotice()]);
      assert.equal(editor.getText(), `see ${lines(20)}`);
    });

    it(`still expands a repeated paste after a kept draft when loaded ${order} paste-expand`, async () => {
      const { editor, submitted, start, type, press } = setup(...extensions);
      await start();
      type(`see ${REX}`);
      press(ENTER);
      await microtask();
      press(paste(lines(20)));
      press(paste(lines(20)));
      assert.deepEqual(submitted, [REX]);
      assert.equal(editor.getText(), `see ${lines(20)}`);
    });
  }
});

describe('worker-notice pass-through and zero-exec contract', () => {
  const RUN = 'run_0123456789ab';
  const TERM = 'term_b190bd57-c1d4-4d08-8b27-a60338f58240';
  const CHECK = `orca orchestration check --run ${RUN} --terminal ${TERM}`;
  const ROUTE_ENV = [
    'ORCA_TERMINAL_HANDLE',
    'ORCA_ENVIRONMENT',
    'ORCA_PAIRING_CODE',
    'ORCA_REMOTE_PAIRING',
    'ORCA_CLI_COMMAND',
    'ORCA_DEV_REPO_ROOT',
  ] as const;

  it('registers only session_start and never accesses exec, message mutation or registration APIs', async () => {
    const fake = fakePi();
    workerNotice(fake.pi);
    assert.deepEqual([...fake.handlers.keys()], ['session_start']);
    assert.equal(fake.handlers.get('session_start')?.length, 1);
    assert.equal(fake.handlers.get('input'), undefined);
    assert.equal(fake.handlers.get('message_start'), undefined);
    assert.equal(fake.handlers.get('agent_settled'), undefined);
    assert.equal(fake.handlers.get('session_shutdown'), undefined);
  });

  it('passes all Orca and Rex notices straight through in tui mode without exec or side effects', async (t) => {
    const previousEnv = ROUTE_ENV.map((key) => [key, process.env[key]] as const);
    t.after(() => {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    for (const key of ROUTE_ENV) delete process.env[key];
    process.env.ORCA_TERMINAL_HANDLE = TERM;

    const fake = fakePi();
    workerNotice(fake.pi);
    const ui = stub<ExtensionUIContext>('ctx.ui', {
      onTerminalInput: () => () => {},
      getEditorText: () => '',
    });
    const ctx = stub<ExtensionContext>('ctx', {
      mode: 'tui',
      hasUI: true,
      ui,
      isIdle: () => true,
      signal: undefined,
    });
    await fake.emit('session_start', { reason: 'startup' }, ctx);

    const inputs = [
      orcaNotice({ count: 1, check: CHECK }),
      orcaNotice({ count: 2, check: CHECK }),
      orcaNotice({ count: 3, ids: ' (msg_1, msg_2, msg_3)', check: CHECK }),
      orcaRepeatNotice({ count: 2, check: CHECK }),
      orcaNotice({ count: 1, check: `orca orchestration check --terminal ${TERM}` }),
      orcaNotice({ count: 1, check: `orca orchestration check --dispatch ctx_0123456789ab --terminal ${TERM}` }),
      'urgent: worker_done heartbeat status unknown',
      ...(['settled', 'blocked', 'error', 'gone', 'timeout'] as const).map((event) => rexNotice({ event })),
      `${rexNotice({ event: 'settled', pane: 'block:1' })} ${rexNotice({ event: 'blocked', pane: 'block:2' })}`,
    ];
    for (const text of inputs) {
      const results = await fake.emit('input', { text, source: 'interactive' }, ctx);
      assert.deepEqual(results, [], `expected pass-through for ${text}`);
    }
  });
});
