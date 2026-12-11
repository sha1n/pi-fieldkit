import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import type { UsageRecord, UsageRecordingAPI } from '../../extensions/subagents/usage-record.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { registerIndexUiStubs, uiKeybindings } from './fixtures/index-ui-stubs.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingSessionFile } from './fixtures/existing-file.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

const agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'background-usage-agent-dir-')));
process.env.PI_CODING_AGENT_DIR = agentDir;

registerIndexUiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

/** pi's own record type where pi has `appendUsage` (1.8.0 on); the local type where it has none. */
type PiUsageRecord = ExtensionAPI extends { appendUsage(record: infer R): void } ? R : UsageRecord;
type AssertTrue<T extends true> = T;
/** Fails to compile if the local `UsageRecord` drifts from pi's. */
export type LocalUsageRecordFitsPi = AssertTrue<UsageRecord extends PiUsageRecord ? true : false>;

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const NOTIFICATION_TYPE = 'subagent-notification';
const RUN_ENTRY = 'subagent-run';
/** What the stub child's `get_state` reports; the child's own model, not the parent's. */
const CHILD_MODEL = { provider: 'child-provider', id: 'child-model', contextWindow: 100_000 };
/** The usage of one assistant message of the stub child. */
const ONE_MESSAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };
/** The usage of one run of the stub child's `normal` scenario: two assistant messages. */
const NORMAL_RUN = { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 };
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [agentDir];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface ToolUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { agentId?: string; status?: string; background?: boolean };
  isError?: boolean;
  usage?: ToolUsage & { cost: { total: number } };
}

type OnUpdate = (partial: ToolResult) => void;

interface RegisteredTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: OnUpdate | undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface RegisteredShortcut {
  handler: (ctx: unknown) => Promise<void> | void;
}

interface Panel {
  handleInput?(data: string): void;
}

interface HarnessOptions {
  scenario?: string;
  /** A pi without `appendUsage`, as pi 1.7.0. */
  withoutAppendUsage?: boolean;
  /** The model the child reports instead of `CHILD_MODEL`. */
  childModel?: { provider: string; id: string; contextWindow: number };
  /** Fields that replace those of the usage of every assistant message of the child. */
  childUsage?: Record<string, unknown>;
  /** Further stub child options, for every child. */
  childOptions?: Record<string, unknown>;
  /** Called synchronously for every entry the extension appends to the session. */
  onAppendEntry?: (customType: string, data: unknown) => void;
}

/** The models pi's registry knows: the child's model only. */
const modelRegistry = {
  find: (provider: string, id: string) =>
    provider === CHILD_MODEL.provider && id === CHILD_MODEL.id
      ? { ...CHILD_MODEL, api: 'openai-completions', name: CHILD_MODEL.id }
      : undefined,
  getAll: () => [{ ...CHILD_MODEL, api: 'openai-completions', name: CHILD_MODEL.id }],
  getAvailable: () => [{ ...CHILD_MODEL, api: 'openai-completions', name: CHILD_MODEL.id }],
};

function harness(options: HarnessOptions = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'background-usage-project-')));
  tempDirs.push(cwd);
  mkdirSync(join(cwd, '.pi', 'agents'), { recursive: true });

  const {
    tools,
    shortcuts,
    members: registering,
  } = captureRegistrations<{
    tool: RegisteredTool;
    shortcut: RegisteredShortcut;
  }>();
  const sent: Array<{ customType: string; details?: Record<string, unknown> }> = [];
  const usageRecords: UsageRecord[] = [];
  const panels: Panel[] = [];
  const entries: Array<{ type: 'custom'; customType: string; data: unknown }> = [];

  const { pi, emit } = fakePi<UsageRecordingAPI>(
    {
      events: fakeEvents(),
      ...registering,
      registerEntryRenderer() {},
      registerFlag() {},
      sendMessage(message) {
        sent.push(message as { customType: string; details?: Record<string, unknown> });
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: 'custom', customType, data: structuredClone(data) });
        options.onAppendEntry?.(customType, data);
      },
      ...(options.withoutAppendUsage
        ? {}
        : {
            appendUsage(record: UsageRecord) {
              usageRecords.push(structuredClone(record));
            },
          }),
      getSettings: () => ({}),
      getThinkingLevel: () => 'medium',
      getAllTools: () => [],
      getActiveTools: () => ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'],
      setActiveTools() {},
    },
    { absent: options.withoutAppendUsage ? ['appendUsage'] : [] },
  );

  const ui = {
    theme: plainTheme,
    notify() {},
    setStatus() {},
    setTitle() {},
    setWorkingMessage() {},
    setWidget() {},
    custom(factory: (...args: unknown[]) => Panel | Promise<Panel>) {
      return new Promise((resolve) => {
        const tui = { requestRender() {}, terminal: { rows: 30, columns: 160 } };
        void Promise.resolve(factory(tui, plainTheme, uiKeybindings, resolve)).then((component) => panels.push(component));
      });
    },
  };
  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    ui,
    model: { provider: 'parent-provider', id: 'parent-model' },
    modelRegistry,
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => join(cwd, 'main-session.jsonl'),
      getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
      getSessionDir: () => cwd,
      getCwd: () => cwd,
      getEntries: () => entries,
      getBranch: () => entries,
    },
  };

  function stubOptions(childUsage: Record<string, unknown> | undefined): string {
    return JSON.stringify({
      model: options.childModel ?? CHILD_MODEL,
      // A session file under the main session's subagent directory makes a run resumable.
      sessionFile: existingSessionFile(join(cwd, 'main-session', 'subagents', 'child.jsonl'), cwd),
      ...(childUsage ? { usage: childUsage } : {}),
      ...options.childOptions,
    });
  }

  const spawn = asSpawn((command: string, args: readonly string[], spawnOptions: object) => {
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    return proc;
  });
  const deps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: stubOptions(options.childUsage),
    },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  } as SubagentsExtensionDeps;

  let ended = false;
  let calls = 0;
  const h = {
    ctx,
    sent,
    usageRecords,
    call(name: string, params: Record<string, unknown>, onUpdate?: OnUpdate): Promise<ToolResult> {
      const tool = tools.get(name);
      assert.ok(tool, `${name} is registered`);
      return tool.execute(`call_${++calls}`, params, new AbortController().signal, onUpdate, ctx);
    },
    /** The run records the extension appended to the session, oldest first. */
    runRecords: () =>
      entries.filter((entry) => entry.customType === RUN_ENTRY).map((entry) => entry.data as { agentId?: string; status?: string }),
    notifications: () => sent.filter((message) => message.customType === NOTIFICATION_TYPE),
    /** Opens the agents panel, whose keys act on its selected run. */
    async openPanel(): Promise<Panel> {
      const shortcut = shortcuts.get('ctrl+alt+a');
      assert.ok(shortcut, 'the agents panel shortcut is registered');
      const opened = panels.length;
      void shortcut.handler(ctx);
      await waitFor(() => panels.length > opened, 'agents panel');
      return panels.at(-1)!;
    },
    async start() {
      createSubagentsExtension(deps)(pi);
      await emit('session_start', { reason: 'startup' }, ctx);
    },
    async end() {
      if (ended) return;
      ended = true;
      await emit('session_shutdown', { reason: 'quit' }, ctx);
    },
    /** Reloads the session: its runs are restored from the entries the extension appended. */
    async reload() {
      await emit('session_shutdown', { reason: 'reload' }, ctx);
      await emit('session_start', { reason: 'reload' }, ctx);
    },
    /** The scenario of every child launched from now on. */
    setScenario(scenario: string) {
      deps.env.STUB_SCENARIO = scenario;
    },
    /** The `childUsage` of every child launched from now on. */
    setChildUsage(childUsage: Record<string, unknown>) {
      deps.env.STUB_OPTIONS = stubOptions(childUsage);
    },
  };
  shutdowns.push(() => h.end());
  return h;
}

const tokensOf = (usage: ToolUsage | undefined) =>
  usage && {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
  };

function assertSubagentRecord(record: UsageRecord | undefined, type: string, tokens: ToolUsage): void {
  assert.ok(record, 'a usage record');
  assert.equal(record.kind, 'subagent');
  assert.equal(record.provider, CHILD_MODEL.provider);
  assert.equal(record.model, CHILD_MODEL.id);
  assert.deepEqual(tokensOf(record.usage), tokens);
  assert.ok(record.note?.includes(type), `the note names the agent type: ${record.note}`);
}

describe('token usage of background runs', () => {
  it('a run started in the background: the tool result carries no tokens, and the run ends with one usage record', async () => {
    const h = harness();
    await h.start();
    const result = await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    assert.equal(result.details?.background, true);
    assert.deepEqual(tokensOf(result.usage), NO_TOKENS);

    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.notifications().length, 1);
    assert.equal(h.usageRecords.length, 1, 'one usage record for the run');
    assertSubagentRecord(h.usageRecords[0], 'explore', NORMAL_RUN);
    await h.end();
  });

  it('a run moved to the background: the tool result carries the tokens spent before, the usage record those spent after', async () => {
    const h = harness({ scenario: 'hang-next-turn' });
    await h.start();
    const pending = h.call('Agent', { description: 'Move me', prompt: 'p', subagent_type: 'general-purpose' });
    // The tool-use turn ends before the second turn starts; the first message's tokens are spent before the move.
    await sleep(300);
    const panel = await h.openPanel();
    panel.handleInput!('b');
    const result = await pending;
    assert.equal(result.details?.background, true);
    assert.equal(
      (result.details as { usage?: { input: number } } | undefined)?.usage?.input,
      ONE_MESSAGE.input,
      'precondition: one message before the move',
    );
    assert.deepEqual(tokensOf(result.usage), ONE_MESSAGE, 'the tokens spent before the move');
    assert.equal(h.usageRecords.length, 0, 'no usage record before the run ends');

    // Stopped from the panel, the run ends with a notification (a TaskStop call would return its result instead).
    panel.handleInput!('x');
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.usageRecords.length, 1, 'one usage record for the run');
    assertSubagentRecord(h.usageRecords[0], 'general-purpose', ONE_MESSAGE);
    await h.end();
  });

  it('a run resumed in the background with SendMessage: each period is counted once', async () => {
    const h = harness();
    await h.start();
    const first = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' });
    assert.equal(first.details?.status, 'completed');
    assert.deepEqual(tokensOf(first.usage), NORMAL_RUN);
    assert.equal(h.usageRecords.length, 0, 'a foreground run records no usage of its own');

    const resumed = await h.call('SendMessage', { to: first.details?.agentId, message: 'more', run_in_background: true });
    assert.notEqual(resumed.isError, true);
    assert.deepEqual(tokensOf(resumed.usage), NO_TOKENS);

    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.notifications()[0].details?.status, 'completed', 'the resume completed');
    assert.equal(h.usageRecords.length, 1, 'one usage record for the resumed period');
    assertSubagentRecord(h.usageRecords[0], 'explore', NORMAL_RUN);
    await h.end();
  });

  it('a run resumed in the background after an attempt that saturated a counter: the record counts the resumed attempt alone', async () => {
    const saturated = { input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: Number.MAX_SAFE_INTEGER };
    const h = harness({ childUsage: saturated });
    await h.start();
    const first = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' });
    assert.equal(first.details?.status, 'completed');
    assert.equal(first.usage?.input, Number.MAX_SAFE_INTEGER, 'precondition: the first attempt saturated the input counter');
    assert.equal(h.usageRecords.length, 0, 'a foreground run records no usage of its own');

    // One assistant message per attempt, so the resumed attempt reports exactly one input token.
    const oneToken = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1 };
    h.setScenario('fire-and-forget');
    h.setChildUsage(oneToken);
    const resumed = await h.call('SendMessage', { to: first.details?.agentId, message: 'more', run_in_background: true });
    assert.notEqual(resumed.isError, true, JSON.stringify(resumed.content));

    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.notifications()[0].details?.status, 'completed', 'the resume completed');
    assert.equal(h.usageRecords.length, 1, `one usage record for the resumed attempt: ${JSON.stringify(h.usageRecords)}`);
    assertSubagentRecord(h.usageRecords[0], 'explore', oneToken);
    await h.end();
  });

  it('a resume moved to the background after an attempt that saturated a counter: the tool result carries the tokens the resumed attempt spent before the move', async () => {
    const saturated = { input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: Number.MAX_SAFE_INTEGER };
    const h = harness({ childUsage: saturated });
    await h.start();
    const first = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' });
    assert.equal(first.details?.status, 'completed');
    assert.equal(first.usage?.input, Number.MAX_SAFE_INTEGER, 'precondition: the first attempt saturated the input counter');

    // The tool-use turn spends one message of one input token; the second turn hangs until the move.
    const oneToken = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1 };
    h.setScenario('hang-next-turn');
    h.setChildUsage(oneToken);
    let toolCalls = 0;
    const pending = h.call('SendMessage', { to: first.details?.agentId, message: 'more' }, (partial) => {
      toolCalls = Math.max(toolCalls, (partial.details as { toolCalls?: number } | undefined)?.toolCalls ?? 0);
    });
    // The tool call starts after its message's usage is counted. The saturated cumulative usage cannot advance,
    // but the tool call count is part of the progress deduplication key and never decreases, so the last
    // progress before the second turn hangs carries it.
    await waitFor(() => toolCalls > 0, 'the tool call of the tool-use turn');
    const panel = await h.openPanel();
    panel.handleInput!('b');
    const resumed = await pending;
    assert.notEqual(resumed.isError, true, JSON.stringify(resumed.content));
    assert.equal(resumed.details?.background, true, 'precondition: the resume moved to the background');
    assert.equal(resumed.usage?.input, 1, 'the tool result carries the token spent before the move');

    panel.handleInput!('x');
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    const recordedInput = h.usageRecords.reduce((sum, record) => sum + record.usage.input, 0);
    // The stub child ends the aborted turn with a message that spends one more token, after the move.
    assert.equal(recordedInput, 1, `the background record holds only the token spent after the move: ${JSON.stringify(h.usageRecords)}`);
    await h.end();
  });

  it('a pi without appendUsage still gets the notification', async () => {
    const h = harness({ withoutAppendUsage: true });
    await h.start();
    const result = await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    assert.notEqual(result.isError, true);
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.notifications().length, 1);
    assert.equal(h.notifications()[0].details?.status, 'completed');
    await h.end();
  });

  it('a foreground run keeps its usage on the tool result and records none', async () => {
    const h = harness();
    await h.start();
    const result = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' });
    assert.equal(result.details?.status, 'completed');
    assert.deepEqual(tokensOf(result.usage), NORMAL_RUN);
    await sleep(100);
    assert.equal(h.usageRecords.length, 0);
    assert.deepEqual(h.notifications(), []);
    await h.end();
  });
});

const FORGED = 'sk-example-secret-value';

describe('the tool result of an attempt resumed before its result is published', () => {
  // A child that does not exit when its stdin closes holds the terminal summary for its stderr drain.
  const slowToExit = { ignoreStdinClose: true, stderrOnStdinClose: 'ENDED ATTEMPT STDERR\n' };

  for (const tool of ['Agent', 'SendMessage'] as const) {
    it(`${tool}: carries the usage the ended attempt spent, not the resumed attempt's`, async () => {
      let onEnded: ((agentId: string) => void) | undefined;
      const h = harness({
        childOptions: slowToExit,
        onAppendEntry(customType, data) {
          const record = data as { agentId?: string; status?: string };
          if (customType !== RUN_ENTRY || record.status !== 'completed' || !onEnded || !record.agentId) return;
          const resume = onEnded;
          onEnded = undefined;
          // The record is written during the transition to completed; the microtask runs once the transition
          // has settled the waiters, long before the stderr drain grace publishes the ended attempt's result.
          queueMicrotask(() => resume(record.agentId!));
        },
      });
      await h.start();
      let agentId: string | undefined;
      if (tool === 'SendMessage') {
        const first = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
        agentId = first.details?.agentId;
        await waitFor(() => h.notifications().length > 0, 'the first attempt ends');
      }
      let pendingSettled = false;
      const resumeCall = new Promise<{ agentId: string; call: Promise<ToolResult>; pendingSettled: boolean }>((resolve) => {
        onEnded = (endedId) => {
          h.setScenario('hang');
          resolve({
            agentId: endedId,
            call: h.call('SendMessage', { to: endedId, message: 'more', run_in_background: true }),
            pendingSettled,
          });
        };
      });
      const pending =
        tool === 'Agent'
          ? h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' })
          : h.call('SendMessage', { to: agentId, message: 'again' });
      void pending.finally(() => (pendingSettled = true)).catch(() => {});

      const started = await resumeCall;
      agentId = started.agentId;
      const resumed = await started.call;
      assert.notEqual(resumed.isError, true, `precondition: the resume started: ${JSON.stringify(resumed.content)}`);
      assert.equal(started.pendingSettled, false, "precondition: the resume started before the ended attempt's result was published");
      assert.equal(pendingSettled, false, "precondition: the resume returned before the ended attempt's result was published");

      const result = await pending;
      assert.notEqual(result.isError, true, `precondition: the ended attempt completed: ${JSON.stringify(result.content)}`);
      // What a completed foreground result reports when no resume follows it.
      assert.deepEqual(
        { status: result.details?.status, background: result.details?.background, usage: tokensOf(result.usage) },
        { status: 'completed', background: false, usage: NORMAL_RUN },
        'the outcome and usage of the ended attempt',
      );
      await h.call('TaskStop', { task_id: agentId });
      await h.end();
    });
  }
});

describe('the model identity of a usage record', () => {
  it('a child reporting a model pi does not know is recorded as unknown, without the reported strings', async () => {
    const h = harness({ childModel: { provider: FORGED, id: FORGED, contextWindow: 100_000 } });
    await h.start();
    await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.usageRecords.length, 1, 'one usage record for the run');
    const record = h.usageRecords[0];
    assert.ok(!JSON.stringify(record).includes(FORGED), `the record carries the reported string: ${JSON.stringify(record)}`);
    assert.equal(record.provider, 'unknown');
    assert.equal(record.model, 'unknown');
    await h.end();
  });

  it('a child reporting a model pi does not know leaves no trace of it in the run records', async () => {
    const h = harness({ childModel: { provider: FORGED, id: FORGED, contextWindow: 100_000 } });
    await h.start();
    await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.ok(h.runRecords().length > 0, 'the run is recorded');
    for (const record of h.runRecords()) assert.ok(!JSON.stringify(record).includes(FORGED), JSON.stringify(record));
    await h.end();
  });

  it("a child reporting a model in pi's registry has it kept in the run record", async () => {
    const h = harness();
    await h.start();
    await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal((h.runRecords().at(-1) as { observedModel?: string }).observedModel, CHILD_MODEL.id);
    await h.end();
  });

  it("a child reporting a model in pi's registry keeps its provider and model", async () => {
    const h = harness();
    await h.start();
    await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(100);
    assert.equal(h.usageRecords.length, 1, 'one usage record for the run');
    assert.equal(h.usageRecords[0].provider, CHILD_MODEL.provider);
    assert.equal(h.usageRecords[0].model, CHILD_MODEL.id);
    await h.end();
  });
});

/** Fails on every number in `value` that is not finite or is negative, naming its path. */
function assertBoundedNumbers(value: unknown, path: string): void {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value) && value >= 0, `${path} is ${value}`);
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => {
      assertBoundedNumbers(item, `${path}[${i}]`);
    });
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertBoundedNumbers(item, `${path}.${key}`);
  }
}

const HUGE_COST = { input: 1e308, output: 1e308, cacheRead: 1e308, cacheWrite: 1e308, total: 1e308 };
const OUT_OF_RANGE_USAGE: Array<[string, Record<string, unknown>]> = [
  [
    'counters whose sum overflows',
    { input: 1e308, output: 1e308, cacheRead: 1e308, cacheWrite: 1e308, totalTokens: 1e308, cost: HUGE_COST },
  ],
  [
    'negative counters',
    {
      input: -10,
      output: -5,
      cacheRead: -1,
      cacheWrite: -1,
      totalTokens: -15,
      cost: { input: -1, output: -1, cacheRead: -1, cacheWrite: -1, total: -1 },
    },
  ],
];

describe('child usage out of range', () => {
  for (const [name, childUsage] of OUT_OF_RANGE_USAGE) {
    it(`${name}: the tool result usage stays finite and non-negative`, async () => {
      const h = harness({ childUsage });
      await h.start();
      const result = await h.call('Agent', { description: 'Fg', prompt: 'p', subagent_type: 'explore' });
      assert.equal(result.details?.status, 'completed');
      assertBoundedNumbers(result.usage, 'result.usage');
      await h.end();
    });

    it(`${name}: the usage record and the notification details stay finite and non-negative`, async () => {
      const h = harness({ childUsage });
      await h.start();
      await h.call('Agent', { description: 'Bg', prompt: 'p', subagent_type: 'explore', run_in_background: true });
      await waitFor(() => h.notifications().length > 0, 'notification');
      await sleep(100);
      // A child whose counters are all rejected spent no countable tokens, and may get no record.
      assert.ok(h.usageRecords.length <= 1, 'at most one usage record for the run');
      h.usageRecords.forEach((record, i) => {
        assertBoundedNumbers(record, `record[${i}]`);
      });
      assertBoundedNumbers(h.notifications()[0].details, 'details');
      await h.end();
    });
  }
});

function assertOneNonzeroRecord(records: readonly UsageRecord[]): void {
  assert.equal(records.length, 1, `one usage record for the run: ${JSON.stringify(records)}`);
  assert.ok(records[0].usage.totalTokens > 0, `the record counts the tokens spent: ${JSON.stringify(records[0].usage)}`);
}

/** Starts a background run that spends one message of tokens, then stalls. */
async function stalledBackgroundRun(h: ReturnType<typeof harness>): Promise<string> {
  const result = await h.call('Agent', { description: 'Stall', prompt: 'p', subagent_type: 'explore', run_in_background: true });
  const agentId = result.details?.agentId;
  assert.ok(agentId, 'the run has an id');
  // The tool-use turn ends before the second turn starts, so one message's tokens are spent.
  await sleep(300);
  return agentId;
}

describe('every end of a background attempt records its usage once', () => {
  it('stopped by TaskStop', async () => {
    const h = harness({ scenario: 'hang-next-turn' });
    await h.start();
    const agentId = await stalledBackgroundRun(h);
    const stopped = await h.call('TaskStop', { task_id: agentId });
    assert.notEqual(stopped.isError, true);
    await sleep(200);
    assertOneNonzeroRecord(h.usageRecords);
    await h.end();
    assertOneNonzeroRecord(h.usageRecords);
  });

  it('stopped from the agents panel', async () => {
    const h = harness({ scenario: 'hang-next-turn' });
    await h.start();
    await stalledBackgroundRun(h);
    const panel = await h.openPanel();
    panel.handleInput!('x');
    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(200);
    assertOneNonzeroRecord(h.usageRecords);
    await h.end();
    assertOneNonzeroRecord(h.usageRecords);
  });

  it('ended by session shutdown', async () => {
    const h = harness({ scenario: 'hang-next-turn' });
    await h.start();
    await stalledBackgroundRun(h);
    await h.end();
    await sleep(200);
    assertOneNonzeroRecord(h.usageRecords);
  });

  it('interrupted by a reload, restored and resumed in the background: only the resumed period is recorded', async () => {
    const h = harness({ scenario: 'hang-next-turn' });
    await h.start();
    const agentId = await stalledBackgroundRun(h);
    await h.reload();
    await sleep(200);
    const before = h.usageRecords.length;

    h.setScenario('normal');
    const resumed = await h.call('SendMessage', { to: agentId, message: 'more', run_in_background: true });
    assert.notEqual(resumed.isError, true, JSON.stringify(resumed.content));
    await waitFor(() => h.notifications().some((n) => n.details?.status === 'completed'), 'completion notification');
    await sleep(100);
    const after = h.usageRecords.slice(before);
    assert.equal(after.length, 1, 'one usage record for the resumed period');
    assertSubagentRecord(after[0], 'explore', NORMAL_RUN);
    await h.end();
  });
});
