import assert from 'node:assert/strict';
import { type TestContext, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { getKeybindings, setKeybindings } from '@earendil-works/pi-tui';
import workerNotice from '../extensions/worker-notice/index.ts';
import { editorTui } from './helpers/editor-tui.ts';
import { type EventPayload, fakePi } from './helpers/fake-pi.ts';
import { stub } from './helpers/stub.ts';
import { waitFor } from './helpers/wait.ts';
import { orcaNotice, orcaRepeatNotice, rexNotice } from './helpers/worker-notices.ts';

const RUN = 'run_0123456789ab';
const OTHER_RUN = 'run_0123456789ac';
const TERM = 'term_b190bd57-c1d4-4d08-8b27-a60338f58240';
const CHECK = `orca orchestration check --run ${RUN} --terminal ${TERM}`;
const NOTICE = `You have 1 orchestration message. Run \`${CHECK}\`.`;
const PLURAL = `You have 2 orchestration messages. Run \`${CHECK}\`.`;
const DONE = { id: 'msg_0123456789ab', type: 'worker_done', from: 'dispatch:ctx_0123456789ab', subject: 'done', body: 'finished' };
const QUESTION = { ...DONE, type: 'ask', subject: 'question', body: 'Which branch should I use?' };

const ROUTE_ENV = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_ENVIRONMENT',
  'ORCA_PAIRING_CODE',
  'ORCA_REMOTE_PAIRING',
  'ORCA_CLI_COMMAND',
  'ORCA_DEV_REPO_ROOT',
] as const;

type Exec = ExtensionAPI['exec'];
type ExecResult = Awaited<ReturnType<Exec>>;
type Input = EventPayload<'input'>;
const reply = (stdout: string, overrides: Partial<ExecResult> = {}): ExecResult => ({
  stdout,
  stderr: '',
  code: 0,
  killed: false,
  truncated: false,
  ...overrides,
});
const mail = (...messages: object[]) => reply(JSON.stringify({ ok: true, result: { messages } }));
const empty = mail();
const continueInput = (results: unknown[]) => {
  for (const result of results) {
    assert.ok(result === undefined || hasAction(result, 'continue'), 'Pi must receive the original input');
  }
};
const hasAction = (result: unknown, action: string) =>
  typeof result === 'object' && result !== null && 'action' in result && result.action === action;
const handled = (results: unknown[]) =>
  assert.ok(
    results.some((result) => hasAction(result, 'handled')),
    'Pi must not start or steer a turn',
  );

function setup(
  t: TestContext,
  {
    terminal = TERM,
    mode = 'tui',
    answer = () => empty,
    editor,
  }: {
    terminal?: string | null;
    mode?: ExtensionContext['mode'];
    answer?: (index: number) => ExecResult | Promise<ExecResult>;
    editor?: ReturnType<typeof editorTui>;
  } = {},
) {
  const previousRoute = ROUTE_ENV.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previousRoute) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of ROUTE_ENV) delete process.env[key];
  if (terminal !== null) process.env.ORCA_TERMINAL_HANDLE = terminal;
  const calls: Parameters<Exec>[] = [];
  const effects: string[] = [];
  const fake = fakePi({
    async exec(...args) {
      calls.push(args);
      return answer(calls.length - 1);
    },
    sendMessage: () => void effects.push('sendMessage'),
    sendUserMessage: () => void effects.push('sendUserMessage'),
    appendEntry: () => void effects.push('appendEntry'),
  });
  t.after(() => assert.deepEqual(effects, [], 'an input gate must not inject messages or mutate the session'));
  workerNotice(fake.pi);
  let controller: AbortController | undefined;
  const ui = stub<ExtensionUIContext>('ctx.ui', {
    onTerminalInput: editor?.addInputListener ?? (() => () => {}),
    getEditorText: editor?.access.getText ?? (() => ''),
    setEditorText: editor?.access.setText ?? (() => void effects.push('setEditorText')),
    notify: () => void effects.push('notify'),
  });
  // Pi exposes a live signal getter; this harness captures the current signal for each event.
  const ctx = () =>
    stub<ExtensionContext>('ctx', {
      mode,
      hasUI: mode === 'tui' || mode === 'rpc',
      ui,
      isIdle: () => !controller,
      signal: controller?.signal,
    });
  const input = (text = NOTICE, overrides: Partial<Input> = {}) =>
    fake.emit(
      'input',
      {
        text,
        source: 'interactive',
        streamingBehavior: controller ? 'steer' : undefined,
        ...overrides,
      },
      ctx(),
    );
  const active = async (delivered: string) => {
    controller = new AbortController();
    await fake.emit('agent_start', {}, ctx());
    await fake.emit(
      'message_start',
      { message: { role: 'user', content: [{ type: 'text', text: delivered }], timestamp: Date.now() } },
      ctx(),
    );
  };
  return {
    calls,
    input,
    active,
    start: (reason: 'startup' | 'new' = 'startup') => fake.emit('session_start', { reason }, ctx()),
    settle: (aborted = false) => {
      controller = undefined;
      return fake.emit('agent_settled', { aborted }, ctx());
    },
    abort: () => controller?.abort(),
    shutdown: async () => {
      await fake.emit('session_shutdown', { reason: 'new' }, ctx());
      controller = undefined;
    },
    lowLevelEnd: () => fake.emit('agent_end', { messages: [] }, ctx()),
  };
}

type Harness = ReturnType<typeof setup>;

function assertPeek(h: Harness, index: number, run = RUN) {
  const call = h.calls[index];
  assert.ok(call, `missing independent Orca peek #${index + 1}`);
  const [command, args, options] = call;
  assert.equal(command, 'orca');
  assert.deepEqual(args.slice(0, 2), ['orchestration', 'check']);
  const groups: string[] = [];
  for (let i = 2; i < args.length; i++) {
    const flag = args[i];
    groups.push(['--run', '--terminal', '--environment'].includes(flag) ? `${flag} ${args[++i]}` : flag);
  }
  assert.deepEqual(groups.sort(), [`--run ${run}`, `--terminal ${TERM}`, '--environment local', '--peek', '--json'].sort());
  assert.ok(options?.timeout && Number.isInteger(options.timeout) && options.timeout <= 60_000, 'explicit bounded deadline');
  assert.ok(
    options.maxBuffer && Number.isInteger(options.maxBuffer) && options.maxBuffer <= 16 * 1024 * 1024,
    'explicit byte cap below the Pi default',
  );
  assert.ok(options.signal instanceof AbortSignal, 'abortable peek');
  return options.signal;
}

function pending(input: Promise<unknown[]>) {
  let resolved = false;
  const result = input.then((value) => {
    resolved = true;
    return value;
  });
  return { result, resolved: () => resolved };
}

async function beginWithWakeup(h: Harness) {
  await h.start();
  continueInput(await h.input());
  assertPeek(h, 0);
  await h.active(NOTICE);
}

describe('Orca wakeup input', () => {
  for (const [label, text] of [
    ['singular', NOTICE],
    ['plural', PLURAL],
  ]) {
    it(`handles a canonical ${label} wakeup only after the scoped peek proves empty`, async (t) => {
      const peek = Promise.withResolvers<ExecResult>();
      const h = setup(t, { answer: () => peek.promise });
      await h.start();
      const input = pending(h.input(text));
      await waitFor(() => h.calls.length > 0 || input.resolved(), 'peek to start');
      try {
        assertPeek(h, 0);
        assert.equal(input.resolved(), false);
      } finally {
        peek.resolve(empty);
      }
      handled(await input.result);
      assert.equal(h.calls.length, 1);
    });
  }

  const skip: [string, Partial<Input>, Parameters<typeof setup>[1]?][] = [
    ['ordinary text', { text: 'Please review the branch.' }],
    ['mixed draft text', { text: `Please review this.\n${NOTICE}` }],
    ['multiple notices', { text: `${NOTICE}\n${PLURAL}` }],
    ['image attachment', { images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] }],
    ['extension input', { source: 'extension' }],
    ['RPC input', { source: 'rpc' }],
    ['non-TUI context', {}, { mode: 'rpc' }],
    ['missing terminal handle', {}, { terminal: null }],
    ['foreign terminal handle', {}, { terminal: TERM.replace('58240', '58241') }],
    ['inexact terminal handle', {}, { terminal: `${TERM} ` }],
    ['unscoped Run', { text: orcaNotice({ check: `orca orchestration check --terminal ${TERM}` }) }],
    ['dispatch scope', { text: orcaNotice({ check: `orca orchestration check --dispatch ctx_0123456789ab --terminal ${TERM}` }) }],
    ['missing terminal argument', { text: orcaNotice({ check: `orca orchestration check --run ${RUN}` }) }],
    ['malformed terminal', { text: NOTICE.replace(TERM, 'term_b190bd57') }, { terminal: 'term_b190bd57' }],
    ['short Run id', { text: NOTICE.replace(RUN, 'run_0123456789a') }],
    ['uppercase Run id', { text: NOTICE.replace(RUN, 'run_0123456789AB') }],
    ['wrong number agreement', { text: PLURAL.replace('messages', 'message') }],
    ['unsupported executable', { text: NOTICE.replace('`orca ', '`/tmp/orca ') }],
    ['unsupported option', { text: orcaNotice({ check: `${CHECK} --environment remote` }) }],
    ['repeated scope', { text: orcaNotice({ check: `${CHECK} --run ${OTHER_RUN}` }) }],
    ['shell suffix', { text: orcaNotice({ check: `${CHECK}; echo no` }) }],
    ['Rex', { text: rexNotice() }],
    ['acknowledgment notice', { text: orcaRepeatNotice({ check: CHECK }) }],
  ];
  for (const [label, input, config] of skip) {
    it(`passes ${label} unchanged without an Orca call`, async (t) => {
      const h = setup(t, config);
      await h.start();
      continueInput(await h.input(input.text, input));
      assert.deepEqual(h.calls, []);
    });
  }

  for (const [key, value] of [
    ['ORCA_ENVIRONMENT', 'remote'],
    ['ORCA_ENVIRONMENT', 'unsupported'],
    ['ORCA_PAIRING_CODE', 'test-pairing'],
    ['ORCA_REMOTE_PAIRING', 'test-remote-pairing'],
    ['ORCA_CLI_COMMAND', 'alternate-orca'],
    ['ORCA_DEV_REPO_ROOT', '/test/orca-dev'],
  ] as const) {
    it(`passes a canonical wakeup unchanged without an Orca call when ${key}=${value}`, async (t) => {
      const h = setup(t);
      process.env[key] = value;
      await h.start();
      continueInput(await h.input());
      assert.deepEqual(h.calls, []);
    });
  }

  const uncertain = [
    ['CLI rejection of this terminal as the Run consumer', reply('{"ok":false,"error":"not the current consumer"}', { code: 1 })],
    ['nonzero exit with empty-looking JSON', { ...empty, code: 1 }],
    ['a killed process with an otherwise successful result', { ...empty, killed: true }],
    ['CLI failure with an empty messages array', reply('{"ok":false,"result":{"messages":[]}}')],
    ['truncated output', { ...empty, code: 1, killed: true, truncated: true }],
    ['malformed JSON', reply('{"ok":true')],
    ['truthy but nonboolean success', reply('{"ok":1,"result":{"messages":[]}}')],
    ['missing messages', reply('{"ok":true,"result":{}}')],
    ['non-array messages', reply('{"ok":true,"result":{"messages":{}}}')],
    ['real mail', mail(DONE)],
    ['exec rejection', new Error('orca is unavailable')],
  ] as const;
  for (const [label, result] of uncertain) {
    it(`passes the original notice on ${label}`, async (t) => {
      const h = setup(t, {
        answer: () => {
          if (result instanceof Error) throw result;
          return result;
        },
      });
      await h.start();
      continueInput(await h.input());
      assertPeek(h, 0);
      assert.equal(h.calls.length, 1);
    });
  }

  it('leaves the draft intact when the isolated submission is handled', async (t) => {
    const keybindings = getKeybindings();
    t.after(() => setKeybindings(keybindings));
    const editor = editorTui();
    const h = setup(t, { editor });
    await h.start();
    const draft = 'Review the tests before committing.';
    editor.type(`${draft}\n${NOTICE}\n`);
    editor.press('\r');
    await Promise.resolve();
    assert.deepEqual(editor.submitted, [NOTICE]);
    handled(await h.input(editor.submitted[0]));
    assertPeek(h, 0);
    assert.equal(editor.editor.getText(), draft);
  });
});

describe('overlapping Orca wakeups', () => {
  for (const [label, recheck, suppress] of [
    ['empty', empty, true],
    ['still nonempty', mail(DONE), false],
    ['uncertain', reply('not JSON'), false],
  ] as const) {
    it(`waits through the first run and rechecks once when the settlement peek is ${label}`, async (t) => {
      const h = setup(t, {
        answer: (index) => (index < 2 ? mail(DONE, { ...DONE, id: 'msg_0123456789ac', priority: 'normal' }) : recheck),
      });
      await beginWithWakeup(h);
      const second = pending(h.input(PLURAL));
      await setImmediate();
      assertPeek(h, 1);
      assert.equal(second.resolved(), false);
      await h.lowLevelEnd();
      await setImmediate();
      assert.equal(second.resolved(), false, 'agent_end does not imply settlement');
      assert.equal(h.calls.length, 2);
      await h.settle();
      (suppress ? handled : continueInput)(await second.result);
      assertPeek(h, 2);
      assert.equal(h.calls.length, 3);
      continueInput(await h.input('Review the branch now.'));
      assert.equal(h.calls.length, 3, 'ordinary user work does not peek');
    });
  }

  for (const [label, message] of [
    ['urgent completion', { ...DONE, priority: 'urgent' }],
    ['high completion', { ...DONE, priority: 'high' }],
    ['question', QUESTION],
  ] as const) {
    it(`passes a steering wakeup carrying ${label} without waiting for settlement`, async (t) => {
      const h = setup(t, { answer: (index) => (index === 0 ? mail(DONE) : mail(DONE, message)) });
      await beginWithWakeup(h);
      const work = pending(h.input(PLURAL));
      await setImmediate();
      assertPeek(h, 1);
      assert.equal(work.resolved(), true, 'real or elevated work must pass on the first peek');
      continueInput(await work.result);
      assert.equal(h.calls.length, 2);
    });
  }

  it('handles an empty steering peek without waiting for settlement', async (t) => {
    const h = setup(t, { answer: (index) => (index === 0 ? mail(DONE) : empty) });
    await beginWithWakeup(h);
    const second = pending(h.input(PLURAL));
    await setImmediate();
    assertPeek(h, 1);
    assert.equal(second.resolved(), true);
    handled(await second.result);
    await h.settle();
    assert.equal(h.calls.length, 2);
  });

  it('does not hold mail for a different Run or for a run started by ordinary user work', async (t) => {
    const h = setup(t, { answer: () => mail(DONE) });
    await beginWithWakeup(h);
    const other = pending(h.input(NOTICE.replace(RUN, OTHER_RUN)));
    await setImmediate();
    assertPeek(h, 1, OTHER_RUN);
    assert.equal(other.resolved(), true);
    continueInput(await other.result);
    await h.settle();
    await h.active('Review the branch now.');
    const real = pending(h.input());
    await setImmediate();
    assertPeek(h, 2);
    assert.equal(real.resolved(), true);
    continueInput(await real.result);
  });

  it('peeks independently for arrivals during a steering peek and its settlement recheck, then for later real work', async (t) => {
    const steering = Promise.withResolvers<ExecResult>();
    const recheck = Promise.withResolvers<ExecResult>();
    const answers = [mail(DONE), steering.promise, mail(QUESTION), recheck.promise, mail(QUESTION), mail(DONE)];
    const h = setup(t, { answer: (index) => answers[index] ?? empty });
    await beginWithWakeup(h);
    const second = pending(h.input(PLURAL));
    try {
      await setImmediate();
      assertPeek(h, 1);
      const duringPeek = pending(h.input());
      await setImmediate();
      assertPeek(h, 2);
      assert.equal(duringPeek.resolved(), true);
      continueInput(await duringPeek.result);
      steering.resolve(mail(DONE));
      await setImmediate();
      assert.equal(second.resolved(), false);
      const settling = h.settle();
      await waitFor(() => h.calls.length >= 4 || second.resolved(), 'settlement recheck');
      assertPeek(h, 3);
      assert.equal(second.resolved(), false, 'settlement alone is not proof of emptiness');
      const duringRecheck = pending(h.input());
      await setImmediate();
      assertPeek(h, 4);
      assert.equal(duringRecheck.resolved(), true);
      continueInput(await duringRecheck.result);
      recheck.resolve(empty);
      await settling;
      handled(await second.result);
      continueInput(await h.input());
      assertPeek(h, 5);
      assert.equal(h.calls.length, 6);
    } finally {
      steering.resolve(empty);
      recheck.resolve(empty);
    }
  });

  for (const cancel of ['abort signal', 'aborted settlement', 'session shutdown'] as const) {
    it(`fails open on ${cancel} without reusing a stale result or Run marker`, async (t) => {
      const peek = Promise.withResolvers<ExecResult>();
      const h = setup(t, { answer: (index) => (index === 1 && cancel !== 'aborted settlement' ? peek.promise : mail(DONE)) });
      await beginWithWakeup(h);
      const input = pending(h.input(PLURAL));
      try {
        await setImmediate();
        const signal = assertPeek(h, 1);
        assert.equal(input.resolved(), false);
        if (cancel === 'abort signal') h.abort();
        else if (cancel === 'aborted settlement') await h.settle(true);
        else await h.shutdown();
        if (cancel !== 'aborted settlement') assert.equal(signal.aborted, true);
        // A successful response racing cancellation must not become proof of emptiness.
        peek.resolve(empty);
        continueInput(await input.result);
        assert.equal(h.calls.length, 2, 'cancellation does not recheck');
        if (cancel === 'abort signal') await h.settle(true);
        if (cancel === 'session shutdown') await h.start('new');
        await h.active('Review the branch now.');
        const later = pending(h.input());
        await setImmediate();
        assertPeek(h, 2);
        assert.equal(later.resolved(), true);
        continueInput(await later.result);
        assert.equal(h.calls.length, 3);
      } finally {
        peek.resolve(empty);
      }
    });
  }
});
