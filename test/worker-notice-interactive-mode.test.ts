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
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { getKeybindings, setKeybindings, type Terminal } from '@earendil-works/pi-tui';
import workerNotice from '../extensions/worker-notice/index.ts';
import { waitFor } from './helpers/wait.ts';
import { orcaNotice, rexNotice } from './helpers/worker-notices.ts';

const ORCA = orcaNotice();
const REX_A = rexNotice({ event: 'settled', title: 'worker-A', pane: 'block:1' });
const REX_B = rexNotice({ event: 'blocked', title: 'worker-B', pane: 'block:2' });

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
}

/** The private members of pi's InteractiveMode these tests use to wire its editor and extensions without running the whole UI. */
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
  setupKeyHandlers(): void;
  setupEditorSubmitHandler(): void;
  bindCurrentSessionExtensions(): Promise<void>;
  showStatus(text: string): void;
}

function userTexts(messages: unknown[]): string[] {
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

/** Sets the given environment variables and returns a function that puts the previous values back. */
function setEnv(values: Record<string, string>): () => void {
  const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const initialKeybindings = getKeybindings();
afterEach(() => setKeybindings(initialKeybindings));

/** pi's interactive mode over a fake terminal and a model that answers every turn at once, with `worker-notice` as its only extension. */
async function interactivePi() {
  const tempDir = mkdtempSync(join(tmpdir(), 'fieldkit-worker-notice-'));
  const agentDir = join(tempDir, 'agent');
  const cwd = join(tempDir, 'cwd');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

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
  const { id, name, reasoning, input, cost, contextWindow, maxTokens } = fakeModel;
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        [fakeModel.provider]: {
          baseUrl: fakeModel.baseUrl,
          api: fakeModel.api,
          apiKey: 'fake-key-no-network',
          models: [{ id, name, reasoning, input, cost, contextWindow, maxTokens }],
        },
      },
    }),
  );

  // pi reads keybindings.json from its agent directory; the user's own could remap the submit key.
  const restoreEnv = setEnv({ PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir });
  const dispose = async (runtime?: { dispose(): Promise<void> }) => {
    try {
      await runtime?.dispose();
    } finally {
      restoreEnv();
      rmSync(tempDir, { recursive: true, force: true });
    }
  };
  try {
    return await start();
  } catch (error) {
    await dispose();
    throw error;
  }

  async function start() {
    const errors: string[] = [];
    /** The user texts of every model request, in order. */
    const delivered: string[][] = [];

    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: join(agentDir, 'models.json'),
    });
    await modelRuntime.setRuntimeApiKey(fakeModel.provider, 'fake-key-no-network');

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [workerNotice],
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
    session.agent.streamFunction = (_model, context) => {
      const stream = createAssistantMessageEventStream();
      delivered.push(userTexts(context.messages));
      const text = `ack ${delivered.length}`;
      queueMicrotask(() => {
        const message = {
          role: 'assistant' as const,
          content: [{ type: 'text' as const, text }],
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
          stopReason: 'stop' as const,
          timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
        stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      });
      return stream;
    };

    const terminal = createFakeTerminal();
    const mode = new InteractiveMode(runtime, { terminal });
    const internals = mode as unknown as InteractiveModeInternals;
    internals.setupKeyHandlers();
    internals.setupEditorSubmitHandler();
    mode.showError = (msg) => {
      errors.push(`showError: ${msg}`);
    };
    mode.showWarning = (msg) => {
      errors.push(`showWarning: ${msg}`);
    };
    internals.showStatus = () => {};
    internals.isInitialized = true;
    await internals.bindCurrentSessionExtensions();

    const prompts: Promise<void>[] = [];
    internals.onInputCallback = (text) => {
      prompts.push(
        session.prompt(text).catch((err: unknown) => {
          errors.push(`prompt error: ${err instanceof Error ? err.message : String(err)}`);
        }),
      );
    };

    internals.ui.setFocus(internals.defaultEditor);
    internals.ui.start();
    // Stopping the UI ends its render timers; the terminal keeps dispatching input to it.
    internals.ui.stop();

    return {
      errors,
      delivered,
      editorText: () => internals.editor.getText(),
      /** Types `text` key by key, presses Enter and waits for the session to finish the turn it started. */
      async submit(text: string) {
        for (const char of text) terminal.deliver(char);
        terminal.deliver('\r');
        await setImmediate();
        await Promise.allSettled(prompts);
        await waitFor(() => session.isIdle, 'session idle');
        await setImmediate();
      },
      cleanup: () => dispose(runtime),
    };
  }
}

describe("worker-notice in pi's interactive mode", () => {
  it('submits a Rex batch typed into a draft as one prompt and restores the draft without the batch separator', async () => {
    const pi = await interactivePi();
    try {
      await pi.submit(`foo${REX_A} ${REX_B}bar`);
      assert.deepEqual(pi.errors, []);
      assert.deepEqual(pi.delivered, [[`${REX_A}\n${REX_B}`]]);
      assert.equal(pi.editorText(), 'foobar');
    } finally {
      await pi.cleanup();
    }
  });

  it('submits an Orca notice typed into a draft alone and restores the draft', async () => {
    const pi = await interactivePi();
    try {
      await pi.submit(`draft\n${ORCA}\n`);
      assert.deepEqual(pi.errors, []);
      assert.deepEqual(pi.delivered, [[ORCA]]);
      assert.equal(pi.editorText(), 'draft');
    } finally {
      await pi.cleanup();
    }
  });
});
