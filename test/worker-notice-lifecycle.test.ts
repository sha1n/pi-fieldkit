import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAssistantMessageEventStream, type Model } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  createAgentSession,
  createAgentSessionRuntime,
  DefaultResourceLoader,
  type ExtensionAPI,
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { getKeybindings, setKeybindings, type Terminal } from '@earendil-works/pi-tui';
import workerNotice from '../extensions/worker-notice/index.ts';
import { waitFor } from './helpers/wait.ts';
import { orcaNotice, orcaRepeatNotice, rexNotice } from './helpers/worker-notices.ts';

const RUN = 'run_0123456789ab';
const TERM = 'term_b190bd57-c1d4-4d08-8b27-a60338f58240';
const CHECK = `orca orchestration check --run ${RUN} --terminal ${TERM}`;
const ORCA_1 = orcaNotice({ count: 1, check: CHECK });
const ORCA_2 = orcaNotice({ count: 2, check: CHECK });
const ORCA_REPEAT = orcaRepeatNotice({ count: 3, check: CHECK });
const REX_A = rexNotice({ event: 'settled', title: 'worker-A', pane: 'block:1' });
const REX_B = rexNotice({ event: 'blocked', title: 'worker-B', pane: 'block:2' });
const DONE_MAIL = { id: 'msg_0123456789ab', type: 'worker_done', from: 'dispatch:ctx_0123456789ab', subject: 'done', body: 'ok' };

const ROUTE_ENV = [
  'ORCA_TERMINAL_HANDLE',
  'ORCA_ENVIRONMENT',
  'ORCA_PAIRING_CODE',
  'ORCA_REMOTE_PAIRING',
  'ORCA_CLI_COMMAND',
  'ORCA_DEV_REPO_ROOT',
] as const;

type ExecResult = Awaited<ReturnType<ExtensionAPI['exec']>>;

const mailJson = (...messages: object[]): ExecResult => ({
  stdout: JSON.stringify({ ok: true, result: { messages } }),
  stderr: '',
  code: 0,
  killed: false,
  truncated: false,
});
const emptyMail = (): ExecResult => mailJson();

interface FakeTerminal extends Terminal {
  deliver(data: string): void;
}

function createFakeTerminal(): FakeTerminal {
  let onInput: (data: string) => void = () => {
    throw new Error('the fake terminal did not start');
  };
  return {
    columns: 120,
    rows: 40,
    kittyProtocolActive: false,
    start(inputHandler) {
      onInput = inputHandler;
    },
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
    deliver(data) {
      onInput(data);
    },
  };
}

interface EditorLike {
  getText(): string;
  setText(text: string): void;
  onSubmit?: (text: string) => void;
}

interface InteractiveModeInternals {
  ui: {
    start(): void;
    stop(): void;
    setFocus(component: unknown): void;
  };
  defaultEditor: EditorLike;
  editor: EditorLike;
  isInitialized: boolean;
  onInputCallback?: (text: string) => void;
  pendingUserInputs: string[];
  compactionQueuedMessages: { text: string }[];
  setupKeyHandlers(): void;
  setupEditorSubmitHandler(): void;
  bindCurrentSessionExtensions(): Promise<void>;
  showStatus(text: string): void;
  queueCompactionMessage(text: string, mode: 'steer' | 'followUp'): void;
  flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
  restoreQueuedMessagesToEditor(options?: { abort?: boolean }): void;
}

interface ExecCall {
  command: string;
  args: string[];
}

interface ModelTurn {
  turn: number;
  userTexts: string[];
  aborted: boolean;
}

function extractUserTexts(messages: unknown[]): string[] {
  const texts: string[] = [];
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) continue;
    const record = msg as { role?: unknown; content?: unknown };
    if (record.role !== 'user') continue;
    if (typeof record.content === 'string') {
      texts.push(record.content);
    } else if (Array.isArray(record.content)) {
      for (const part of record.content) {
        if (typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text') {
          texts.push(String((part as { text?: unknown }).text ?? ''));
        }
      }
    }
  }
  return texts;
}

const initialKeybindings = getKeybindings();
afterEach(() => setKeybindings(initialKeybindings));

async function createLifecycleEnv(answerExec: (index: number) => ExecResult | Promise<ExecResult> = () => emptyMail()) {
  const tempDir = mkdtempSync(join(tmpdir(), 'fieldkit-worker-notice-'));
  const agentDir = join(tempDir, 'agent');
  const cwd = join(tempDir, 'cwd');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        'worker-notice-fake': {
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-completions',
          apiKey: 'fake-key-no-network',
          models: [
            {
              id: 'worker-notice-fake',
              name: 'Worker Notice Fake',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4_096,
            },
          ],
        },
      },
    }),
  );

  const prevEnv = new Map<string, string | undefined>();
  for (const key of ROUTE_ENV) {
    prevEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.ORCA_TERMINAL_HANDLE = TERM;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = '1';

  const execCalls: ExecCall[] = [];
  const errors: string[] = [];
  const modelTurns: ModelTurn[] = [];
  const turnGates = new Map<number, PromiseWithResolvers<void>>();
  let holdTurns = false;

  const fakeModel: Model<'openai-completions'> = {
    id: 'worker-notice-fake',
    name: 'Worker Notice Fake',
    api: 'openai-completions',
    provider: 'worker-notice-fake',
    baseUrl: 'http://127.0.0.1:1/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4_096,
  };

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'),
  });
  await modelRuntime.setRuntimeApiKey('worker-notice-fake', 'fake-key-no-network');

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });

  const wrappedExtension = (pi: ExtensionAPI) => {
    const proxiedPi = new Proxy(pi, {
      get(target, prop, receiver) {
        if (prop === 'exec') {
          return async (command: string, args: string[]) => {
            const index = execCalls.length;
            execCalls.push({ command, args: [...args] });
            return answerExec(index);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    workerNotice(proxiedPi);
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [wrappedExtension],
  });
  await resourceLoader.reload();

  const sessionManager = SessionManager.inMemory(cwd);
  const runtime = await createAgentSessionRuntime(
    async ({ cwd: rCwd, agentDir: rAgentDir }) => {
      const { session, extensionsResult } = await createAgentSession({
        cwd: rCwd,
        agentDir: rAgentDir,
        model: fakeModel,
        modelRuntime,
        settingsManager,
        resourceLoader,
        sessionManager,
        noTools: 'all',
      });
      return {
        session,
        extensionsResult,
        services: {
          cwd: rCwd,
          agentDir: rAgentDir,
          modelRuntime,
          settingsManager,
          resourceLoader,
          diagnostics: [],
        },
        diagnostics: [],
      };
    },
    { cwd, agentDir, sessionManager },
  );

  const session: AgentSession = runtime.session;
  session.agent.streamFunction = (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const turn = modelTurns.length;
    const record: ModelTurn = {
      turn,
      userTexts: extractUserTexts(context.messages),
      aborted: false,
    };
    modelTurns.push(record);
    const gate = Promise.withResolvers<void>();
    turnGates.set(turn, gate);

    queueMicrotask(() => {
      const finish = () => {
        const aborted = Boolean(options?.signal?.aborted);
        record.aborted = aborted;
        const message = {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text: aborted ? '' : `ack ${turn}` }],
          api: fakeModel.api,
          provider: fakeModel.provider,
          model: fakeModel.id,
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: aborted ? ('aborted' as const) : ('stop' as const),
          ...(aborted ? { errorMessage: 'Request was aborted' } : {}),
          timestamp: Date.now(),
        };
        if (aborted) {
          stream.push({ type: 'error', reason: 'aborted', error: message });
        } else {
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: `ack ${turn}`, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: `ack ${turn}`, partial: message });
          stream.push({ type: 'done', reason: 'stop', message });
        }
        stream.end();
      };

      if (holdTurns && !options?.signal?.aborted) {
        const onAbort = () => gate.resolve();
        options?.signal?.addEventListener('abort', onAbort, { once: true });
        void gate.promise.finally(() => {
          options?.signal?.removeEventListener('abort', onAbort);
          finish();
        });
        return;
      }
      gate.resolve();
      finish();
    });
    return stream;
  };

  const terminal = createFakeTerminal();
  const modeInstance = new InteractiveMode(runtime, { terminal });
  const modeUi = modeInstance as unknown as InteractiveModeInternals;
  modeUi.setupKeyHandlers();
  modeUi.setupEditorSubmitHandler();
  modeInstance.showError = (msg) => {
    errors.push(`showError: ${msg}`);
  };
  modeInstance.showWarning = (msg) => {
    errors.push(`showWarning: ${msg}`);
  };
  modeUi.showStatus = () => {};
  modeUi.isInitialized = true;
  await modeUi.bindCurrentSessionExtensions();

  const idleSubmitPromises: Promise<void>[] = [];
  modeUi.onInputCallback = (text) => {
    idleSubmitPromises.push(
      session.prompt(text).catch((err: unknown) => {
        errors.push(`prompt error: ${err instanceof Error ? err.message : String(err)}`);
      }),
    );
  };

  const allDeliveredUserTexts = (): string[] => {
    const seen = new Set<string>();
    for (const turn of modelTurns) {
      for (const text of turn.userTexts) seen.add(text);
    }
    return [...seen];
  };

  const releaseAllTurns = () => {
    for (const gate of turnGates.values()) gate.resolve();
  };

  const settleAll = async (timeoutMs = 2_000) => {
    holdTurns = false;
    releaseAllTurns();
    await Promise.allSettled(idleSubmitPromises);
    await waitFor(() => session.isIdle, 'session idle', { timeoutMs });
    await setImmediate();
  };

  const cleanup = async () => {
    holdTurns = false;
    releaseAllTurns();
    try {
      await runtime.dispose();
    } finally {
      for (const key of ROUTE_ENV) {
        const value = prevEnv.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (prevOffline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = prevOffline;
      rmSync(tempDir, { recursive: true, force: true });
    }
  };

  return {
    session,
    modeInstance,
    modeUi,
    terminal,
    execCalls,
    errors,
    modelTurns,
    setHoldTurns: (value: boolean) => {
      holdTurns = value;
    },
    releaseAllTurns,
    allDeliveredUserTexts,
    settleAll,
    cleanup,
  };
}

describe('worker-notice real Pi TUI lifecycle', () => {
  it('delivers both queued compaction steering notices without calling exec', async () => {
    const env = await createLifecycleEnv(() => emptyMail());
    try {
      env.modeUi.queueCompactionMessage(ORCA_1, 'steer');
      env.modeUi.queueCompactionMessage(REX_A, 'steer');
      await env.modeUi.flushCompactionQueue();
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.deepEqual(env.session.getFollowUpMessages(), []);
      const delivered = env.allDeliveredUserTexts();
      assert.ok(delivered.includes(ORCA_1), `expected ${ORCA_1} in ${JSON.stringify(delivered)}`);
      assert.ok(delivered.includes(REX_A), `expected ${REX_A} in ${JSON.stringify(delivered)}`);
    } finally {
      await env.cleanup();
    }
  });

  it('delivers a compaction followUp notice queued after an Orca wakeup without calling exec', async () => {
    const env = await createLifecycleEnv(() => emptyMail());
    try {
      env.modeUi.queueCompactionMessage(ORCA_1, 'steer');
      env.modeUi.queueCompactionMessage(REX_A, 'followUp');
      await env.modeUi.flushCompactionQueue();
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.deepEqual(env.session.getFollowUpMessages(), []);
      const delivered = env.allDeliveredUserTexts();
      assert.ok(delivered.includes(ORCA_1), `expected ${ORCA_1} in ${JSON.stringify(delivered)}`);
      assert.ok(delivered.includes(REX_A), `expected ${REX_A} in ${JSON.stringify(delivered)}`);
    } finally {
      await env.cleanup();
    }
  });

  it('delivers two queued Orca compaction steering wakeups without calling exec', async () => {
    const env = await createLifecycleEnv((index) => (index === 0 ? emptyMail() : mailJson(DONE_MAIL)));
    try {
      env.modeUi.queueCompactionMessage(ORCA_1, 'steer');
      env.modeUi.queueCompactionMessage(ORCA_2, 'steer');
      await env.modeUi.flushCompactionQueue();
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      const delivered = env.allDeliveredUserTexts();
      assert.ok(delivered.includes(ORCA_1), `expected ${ORCA_1} in ${JSON.stringify(delivered)}`);
      assert.ok(delivered.includes(ORCA_2), `expected ${ORCA_2} in ${JSON.stringify(delivered)}`);
    } finally {
      await env.cleanup();
    }
  });

  it('recovers a queued Orca steering wakeup to the editor on abort without starting a second run', async () => {
    const env = await createLifecycleEnv(() => mailJson(DONE_MAIL));
    try {
      env.setHoldTurns(true);
      const run1 = env.session.prompt(ORCA_1);
      await waitFor(() => env.modelTurns.length === 1, 'run1 started');
      const second = env.session.prompt(ORCA_2, { streamingBehavior: 'steer' }).catch((err: unknown) => {
        env.errors.push(`second prompt error: ${err instanceof Error ? err.message : String(err)}`);
      });
      await waitFor(() => env.session.getSteeringMessages().includes(ORCA_2) || env.execCalls.length >= 2, 'ORCA_2 queued or exec');
      if (env.execCalls.length >= 2) await setImmediate();
      env.modeUi.restoreQueuedMessagesToEditor({ abort: true });
      env.setHoldTurns(false);
      env.releaseAllTurns();
      await Promise.allSettled([run1, second]);
      await waitFor(() => env.session.isIdle, 'aborted session idle');
      await setImmediate();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.equal(env.modeUi.editor.getText(), ORCA_2);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.equal(env.modelTurns.length, 1);
    } finally {
      await env.cleanup();
    }
  });

  it('recovers mixed Orca and Rex steering wakeups to the editor on abort without calling exec', async () => {
    const env = await createLifecycleEnv(() => mailJson(DONE_MAIL));
    try {
      env.setHoldTurns(true);
      const run1 = env.session.prompt(ORCA_1);
      await waitFor(() => env.modelTurns.length === 1, 'run1 started');
      const second = env.session.prompt(ORCA_2, { streamingBehavior: 'steer' }).catch((err: unknown) => {
        env.errors.push(`second prompt error: ${err instanceof Error ? err.message : String(err)}`);
      });
      const third = env.session.prompt(REX_A, { streamingBehavior: 'steer' }).catch((err: unknown) => {
        env.errors.push(`third prompt error: ${err instanceof Error ? err.message : String(err)}`);
      });
      await waitFor(
        () =>
          (env.session.getSteeringMessages().includes(ORCA_2) && env.session.getSteeringMessages().includes(REX_A)) ||
          env.execCalls.length >= 2,
        'mixed steering wakeups queued or exec',
      );
      if (env.execCalls.length >= 2) await setImmediate();
      env.modeUi.restoreQueuedMessagesToEditor({ abort: true });
      env.setHoldTurns(false);
      env.releaseAllTurns();
      await Promise.allSettled([run1, second, third]);
      await waitFor(() => env.session.isIdle, 'aborted session idle');
      await setImmediate();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      const restored = env.modeUi.editor.getText();
      assert.ok(restored.includes(ORCA_2), `expected ${ORCA_2} in ${JSON.stringify(restored)}`);
      assert.ok(restored.includes(REX_A), `expected ${REX_A} in ${JSON.stringify(restored)}`);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.equal(env.modelTurns.length, 1);
    } finally {
      await env.cleanup();
    }
  });

  it('delivers concurrent TUI-serialized idle Orca and Rex arrivals without calling exec', async () => {
    const env = await createLifecycleEnv(() => mailJson(DONE_MAIL));
    try {
      env.setHoldTurns(true);
      env.modeUi.onInputCallback = undefined;
      const loop = (async () => {
        for (let count = 0; count < 2; count++) {
          const text = await env.modeInstance.getUserInput();
          try {
            await env.session.prompt(text);
          } catch (err: unknown) {
            env.errors.push(`TUI loop prompt #${count}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      })();
      env.modeUi.defaultEditor.onSubmit?.(ORCA_1);
      env.modeUi.defaultEditor.onSubmit?.(REX_A);
      await waitFor(() => env.modelTurns.length >= 1 || env.execCalls.length >= 1, 'first serialized arrival');
      env.setHoldTurns(false);
      env.releaseAllTurns();
      await loop;
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.deepEqual(env.session.getFollowUpMessages(), []);
      const delivered = env.allDeliveredUserTexts();
      assert.ok(delivered.includes(ORCA_1), `expected ${ORCA_1} in ${JSON.stringify(delivered)}`);
      assert.ok(delivered.includes(REX_A), `expected ${REX_A} in ${JSON.stringify(delivered)}`);
    } finally {
      await env.cleanup();
    }
  });

  it('delivers concurrent streaming Orca, repeat and Rex arrivals without calling exec', async () => {
    const env = await createLifecycleEnv(() => mailJson(DONE_MAIL));
    try {
      env.setHoldTurns(true);
      const run1 = env.session.prompt(ORCA_1);
      await waitFor(() => env.modelTurns.length === 1, 'run1 started');
      const queued = [
        env.session.prompt(ORCA_2, { streamingBehavior: 'steer' }),
        env.session.prompt(REX_A, { streamingBehavior: 'steer' }),
        env.session.prompt(ORCA_REPEAT, { streamingBehavior: 'steer' }),
        env.session.prompt(REX_B, { streamingBehavior: 'followUp' }),
      ].map((promise, index) =>
        promise.catch((err: unknown) => {
          env.errors.push(`concurrent prompt #${index}: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
      await waitFor(
        () =>
          (env.session.getSteeringMessages().includes(ORCA_2) &&
            env.session.getSteeringMessages().includes(REX_A) &&
            env.session.getSteeringMessages().includes(ORCA_REPEAT) &&
            env.session.getFollowUpMessages().includes(REX_B)) ||
          env.execCalls.length >= 2,
        'all concurrent arrivals queued or exec',
      );
      env.setHoldTurns(false);
      env.releaseAllTurns();
      await Promise.allSettled([run1, ...queued]);
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.deepEqual(env.session.getSteeringMessages(), []);
      assert.deepEqual(env.session.getFollowUpMessages(), []);
      const delivered = env.allDeliveredUserTexts();
      for (const expected of [ORCA_1, ORCA_2, REX_A, ORCA_REPEAT, REX_B]) {
        assert.ok(delivered.includes(expected), `expected ${expected} in ${JSON.stringify(delivered)}`);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('isolates a Rex batch and an Orca wakeup typed into the real TUI editor while delivering notices cleanly', async () => {
    const env = await createLifecycleEnv(() => emptyMail());
    try {
      env.modeUi.ui.setFocus(env.modeUi.defaultEditor);
      env.modeUi.ui.start();
      // Keep input dispatch active while disabling render timers.
      env.modeUi.ui.stop();

      const typeChunk = (text: string) => {
        for (const char of text) env.terminal.deliver(char);
      };

      typeChunk(`foo${REX_A} ${REX_B}bar`);
      env.terminal.deliver('\r');
      await setImmediate();
      await env.settleAll();
      assert.equal(env.modeUi.editor.getText(), 'foobar');
      assert.ok(env.allDeliveredUserTexts().includes(`${REX_A}\n${REX_B}`));

      env.modeUi.editor.setText('');
      typeChunk(`draft\n${ORCA_1}\n`);
      env.terminal.deliver('\r');
      await setImmediate();
      await env.settleAll();
      assert.deepEqual(env.execCalls, []);
      assert.deepEqual(env.errors, []);
      assert.equal(env.modeUi.editor.getText(), 'draft');
      assert.ok(env.allDeliveredUserTexts().includes(ORCA_1));
    } finally {
      await env.cleanup();
    }
  });
});
