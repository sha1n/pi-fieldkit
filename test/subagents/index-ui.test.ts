import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { AGENT_ROWS_HOST, AGENT_ROWS_SOURCE, isAgentRowsSource, type AgentRowsSource } from '../../lib/agent-rows.ts';
import { captureRegistrations, fakeEvents, fakePi, type EventName, type EventPayload } from '../helpers/fake-pi.ts';
import { markingTheme, registerIndexUiStubs, UI_KEYS, uiKeybindings } from './fixtures/index-ui-stubs.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

const agentDir = mkdtempSync(join(tmpdir(), 'index-ui-agent-dir-'));
process.env.PI_CODING_AGENT_DIR = agentDir;

registerIndexUiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { AGENTS_WIDGET_KEY } = await import('../../extensions/subagents/ui/widget.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const STALE = 'This extension ctx is stale after session replacement or reload.';
const VIEWER_OVERLAY = { overlay: true, overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'top-left' } };

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [agentDir];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && isAlive(child.pid)) process.kill(child.pid, 'SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { agentId?: string; status?: string };
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface RegisteredCommand {
  description?: string;
  handler: (args: string, ctx: unknown) => Promise<void> | void;
}

interface RegisteredShortcut {
  description?: string;
  handler: (ctx: unknown) => Promise<void> | void;
}

interface Rendered {
  render(width: number): string[];
  handleInput?(data: string): void;
  dispose?(): void;
  selectedAgentId?: string;
}

type WidgetContent = string[] | ((tui: unknown, theme: unknown) => Rendered) | undefined;

interface WidgetCall {
  key: string;
  content: WidgetContent;
  options: { placement?: string } | undefined;
}

interface CustomCall {
  options: Record<string, unknown> | undefined;
  component: Rendered | undefined;
  closed: boolean;
  result: unknown;
  /** How many times the factory's `done` was called. */
  doneCalls: number;
}

interface HarnessOptions {
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  /** pi's run mode; any other string stands in for a mode this extension does not know. */
  mode?: string;
  /** `ctx.hasUI`; defaults to true in TUI and RPC mode only, as in pi. */
  hasUI?: boolean;
  /** pi's merged settings, as `pi.getSettings()` returns them. */
  settings?: Record<string, unknown>;
  /** Files under `<cwd>/.pi/agents/`. */
  projectAgents?: Record<string, string>;
  /** The theme `ctx.ui.custom` hands to component factories. */
  theme?: unknown;
  /** `ctx.ui.notify` records the notice, then throws. */
  notifyThrows?: boolean;
}

const fakeTui = { requestRender() {}, terminal: { rows: 30, columns: 160 } };

/**
 * A fake pi and ctx with a recording UI. After `endSession()` every access to pi or ctx
 * is recorded; after `invalidate()` ctx and pi accessors also throw, as pi's do.
 */
function harness(options: HarnessOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'index-ui-project-'));
  tempDirs.push(cwd);
  const agentsDir = join(cwd, '.pi', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const [name, content] of Object.entries(options.projectAgents ?? {})) writeFileSync(join(agentsDir, name), content);
  const mode = options.mode ?? 'tui';
  const hasUI = options.hasUI ?? (mode === 'tui' || mode === 'rpc');

  const {
    tools,
    commands,
    shortcuts,
    members: registering,
  } = captureRegistrations<{
    tool: RegisteredTool;
    command: RegisteredCommand;
    shortcut: RegisteredShortcut;
  }>();
  const sent: Array<{ customType: string; details?: Record<string, unknown> }> = [];
  const pids: number[] = [];
  const widgetCalls: WidgetCall[] = [];
  const customCalls: CustomCall[] = [];
  const notices: Array<{ message: string; type: string | undefined }> = [];
  const pasted: string[] = [];

  let ended = false;
  let stale = false;
  const accessesAfterEnd: string[] = [];
  let clock = Date.now();

  const guard = <T extends object>(target: T, path: string): T =>
    new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol' || prop === 'then') return Reflect.get(t, prop, receiver);
        if (ended) accessesAfterEnd.push(`${path}.${prop}`);
        if (stale) throw new Error(STALE);
        const value = Reflect.get(t, prop, receiver);
        return value && typeof value === 'object' ? guard(value, `${path}.${prop}`) : value;
      },
    });

  const events = fakeEvents();
  const {
    pi: rawPi,
    emit: emitEvent,
    emitPartial: emitPartialEvent,
  } = fakePi({
    ...registering,
    events,
    registerEntryRenderer() {},
    registerFlag() {},
    sendMessage(message) {
      sent.push(message as { customType: string; details?: Record<string, unknown> });
    },
    appendEntry() {},
    getSettings: () => structuredClone(options.settings ?? {}),
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'],
    setActiveTools() {},
  });
  const pi = guard(rawPi, 'pi');

  const ui = {
    theme: markingTheme,
    notify(message: string, type?: string) {
      notices.push({ message, type });
      if (options.notifyThrows) throw new Error('notify failed');
    },
    setStatus() {},
    pasteToEditor(text: string) {
      pasted.push(text);
    },
    setTitle() {},
    setWorkingMessage() {},
    setWidget(key: string, content: WidgetContent, widgetOptions?: { placement?: string }) {
      widgetCalls.push({ key, content, options: widgetOptions });
    },
    custom(factory: (...args: unknown[]) => Rendered | Promise<Rendered>, customOptions?: Record<string, unknown>) {
      const call: CustomCall = { options: customOptions, component: undefined, closed: false, result: undefined, doneCalls: 0 };
      customCalls.push(call);
      // RPC mode: custom() is unavailable and returns undefined; print and JSON: a no-op.
      if (mode !== 'tui') return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const done = (value: unknown) => {
          call.doneCalls++;
          call.closed = true;
          call.result = value;
          resolve(value);
        };
        void Promise.resolve(factory(fakeTui, options.theme ?? plainTheme, uiKeybindings, done)).then((component) => {
          call.component = component;
        });
      });
    },
  };
  const ctx = guard(
    {
      cwd,
      mode,
      hasUI,
      ui,
      model: { provider: 'stub', id: 'parent-model' },
      isProjectTrusted: () => true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => join(cwd, 'main-session.jsonl'),
        getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
        getSessionDir: () => cwd,
        getCwd: () => cwd,
        getEntries: () => [],
        getBranch: () => [],
      },
    },
    'ctx',
  );

  const spawn = asSpawn((command: string, args: readonly string[], spawnOptions: object) => {
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  });

  const deps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: JSON.stringify(options.stubOptions ?? {}),
    },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    /** The clock the widget measures "finished less than 30 seconds ago" with. */
    now: () => clock,
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  } as SubagentsExtensionDeps;

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  const widgets = () => widgetCalls.filter((call) => call.key === AGENTS_WIDGET_KEY);

  const h = {
    cwd,
    agentsDir,
    ctx,
    /** The `pi.events` bus the extension shares with other extensions, such as the footer. */
    events,
    tools,
    commands,
    shortcuts,
    sent,
    pids,
    widgetCalls,
    customCalls,
    notices,
    /** The texts handed to `ctx.ui.pasteToEditor`, oldest first. */
    pasted,
    accessesAfterEnd,
    emit,
    emitPartial,
    advanceClock: (ms: number) => {
      clock += ms;
    },
    load: () => createSubagentsExtension(deps)(pi),
    start: () => emit('session_start', { reason: 'startup' }),
    endSession: async () => {
      if (ended) return;
      await emit('session_shutdown', { reason: 'quit' });
      ended = true;
    },
    invalidate: () => {
      ended = true;
      stale = true;
    },
    noProcess: () => waitFor(() => pids.every((pid) => !isAlive(pid)), 'no child process', { timeoutMs: 15_000 }),
    /** The content of the latest `setWidget("subagents", …)` call. */
    lastWidget: () => widgets().at(-1),
    widgets,
    /** Runs `/agents <args>` the way pi does, with the session's ctx. */
    agents: (args: string) => {
      const command = commands.get('agents');
      assert.ok(command, '/agents is registered');
      return command.handler(args, ctx);
    },
    noticeText: () => notices.map((notice) => notice.message).join('\n'),
  };
  shutdowns.push(async () => {
    if (!ended) await h.endSession();
  });
  return h;
}

type Harness = ReturnType<typeof harness>;

let callCounter = 0;

async function callAgent(h: Harness, params: Record<string, unknown>): Promise<ToolResult> {
  const tool = h.tools.get('Agent');
  assert.ok(tool, 'Agent is registered');
  return tool.execute(`call_${++callCounter}`, params, new AbortController().signal, undefined, h.ctx);
}

async function startBackground(h: Harness, description: string): Promise<string> {
  const result = await callAgent(h, {
    description,
    prompt: 'p',
    subagent_type: 'general-purpose',
    run_in_background: true,
  });
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string', `background start: ${JSON.stringify(result)}`);
  return agentId as string;
}

function widgetText(call: WidgetCall | undefined): string | undefined {
  if (!call || call.content === undefined) return undefined;
  if (Array.isArray(call.content)) return call.content.join('\n');
  return call.content(fakeTui, plainTheme).render(160).join('\n');
}

const definitionFile = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\nYou are ${name}.\n`;

let rejections: unknown[];
const onRejection = (reason: unknown) => rejections.push(reason);

beforeEach(() => {
  rejections = [];
  process.on('unhandledRejection', onRejection);
});

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  assert.deepEqual(rejections, [], 'no unhandled rejection');
});

describe('agents widget', () => {
  it('is not shown while the session has no runs', async () => {
    const h = harness();
    h.load();
    await h.start();
    await sleep(1_200);
    assert.equal(widgetText(h.lastWidget()), undefined);
  });

  it('is set below the editor under the key "subagents" while a run is active, with the shortcut hint', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    assert.equal(AGENTS_WIDGET_KEY, 'subagents');
    assert.equal(h.lastWidget()?.options?.placement, 'belowEditor');
    assert.match(widgetText(h.lastWidget())!, /alt\+a agents/);
    await h.endSession();
    await h.noProcess();
  });

  it('keeps a finished run for 30 seconds, then clears the widget', async () => {
    const h = harness({ stubOptions: { finalText: 'done' } });
    h.load();
    await h.start();
    const result = await callAgent(h, { description: 'Map the routes', prompt: 'p', subagent_type: 'general-purpose' });
    assert.equal(result.details?.status, 'completed');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Map the routes') === true, 'widget with the finished run');
    h.advanceClock(31_000);
    // The widget refreshes at least once a second, so a cleared widget shows within three.
    await waitFor(() => h.widgets().length > 0 && h.lastWidget()?.content === undefined, 'widget cleared', { timeoutMs: 3_000 });
    await h.endSession();
    await h.noProcess();
  });

  it('shows the configured shortcut in its hint, and no hint when the shortcut is null', async () => {
    for (const [shortcut, expected] of [
      ['ctrl+shift+g', /ctrl\+shift\+g agents/],
      [null, undefined],
    ] as const) {
      const h = harness({ scenario: 'hang', settings: { subagents: { shortcut } } });
      h.load();
      await h.start();
      await startBackground(h, 'Find auth code');
      await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
      const text = widgetText(h.lastWidget())!;
      if (expected) assert.match(text, expected);
      else assert.doesNotMatch(text, /alt\+a|agents\s*$/m);
      await h.endSession();
      await h.noProcess();
    }
  });

  it('is sent as plain lines in RPC mode', async () => {
    const h = harness({ scenario: 'hang', mode: 'rpc' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    const content = h.lastWidget()?.content;
    assert.ok(Array.isArray(content), 'RPC widget content is a string array, not a component factory');
    for (const line of content) {
      assert.equal(typeof line, 'string');
      assert.doesNotMatch(line, /<\/?[a-z:]+>/, 'RPC lines carry no theme styling');
    }
    await h.endSession();
    await h.noProcess();
  });

  it('shows the context use of a run as a plain used/window count in RPC mode', async () => {
    // Spacing the child's events makes it likely, though timers do not guarantee it, that the running row with 15/99
    // is published while the refresh for the ended run is still pending.
    const h = harness({ mode: 'rpc', stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 99 }, eventDelayMs: 10 } });
    h.load();
    await h.start();
    const result = await callAgent(h, { description: 'Map the routes', prompt: 'p', subagent_type: 'general-purpose' });
    assert.equal(result.details?.status, 'completed');
    // The widget is rate-limited, so its update for the ended run may land after the tool result.
    const settledRow = () =>
      widgetText(h.lastWidget())
        ?.split('\n')
        .find((line) => line.includes('Map the routes') && line.includes(' done '));
    await waitFor(() => settledRow() !== undefined, 'widget with the ended run');
    const content = h.lastWidget()?.content;
    assert.ok(Array.isArray(content), 'RPC widget content is a string array');
    // The stub's last assistant message reports 15 total tokens.
    assert.match(settledRow()!, /^ ✓ general-purpose {2}\S+ +Map the routes {2}done {3,}15\/99 {3,}\d+s$/);
    for (const line of content) assert.ok(!line.includes('\x1b'), `RPC line without escapes: ${JSON.stringify(line)}`);
    await h.endSession();
    await h.noProcess();
  });

  it('shows the context use of a run as an inverse-video used/window chip in TUI mode', async () => {
    const h = harness({ stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 99 } } });
    h.load();
    await h.start();
    const result = await callAgent(h, { description: 'Map the routes', prompt: 'p', subagent_type: 'general-purpose' });
    assert.equal(result.details?.status, 'completed');
    await waitFor(() => stripVTControlCharacters(widgetText(h.lastWidget()) ?? '').includes('15/99'), 'widget with the context count');
    const content = h.lastWidget()!.content;
    assert.equal(typeof content, 'function', 'the widget renders through the theme');
    const text = (content as (tui: unknown, theme: unknown) => Rendered)(fakeTui, markingTheme).render(160).join('\n');
    assert.match(text, /<success>\x1b\[7m 15\/99 \x1b\[27m<\/success>/);
    assert.doesNotMatch(text, /[█░]/);
    await h.endSession();
    await h.noProcess();
  });

  for (const mode of ['print', 'json'] as const) {
    it(`is never set in ${mode} mode`, async () => {
      const h = harness({ mode });
      h.load();
      await h.start();
      const result = await callAgent(h, { description: 'Find auth code', prompt: 'p', subagent_type: 'general-purpose' });
      assert.equal(result.details?.status, 'completed');
      await sleep(1_200);
      assert.deepEqual(h.widgetCalls, []);
      assert.deepEqual(h.customCalls, []);
      await h.endSession();
      await h.noProcess();
    });
  }
});

describe('agents widget factory outside TUI mode', () => {
  const isFactory = (call: WidgetCall) => typeof call.content === 'function';

  for (const mode of ['print', 'json', 'unknown'] as const) {
    it(`is never set as a factory in ${mode} mode, even with hasUI`, async () => {
      const h = harness({ mode, hasUI: true, scenario: 'hang' });
      h.load();
      await h.start();
      void callAgent(h, { description: 'Find auth code', prompt: 'p', subagent_type: 'general-purpose' }).catch(() => {});
      await waitFor(() => h.pids.length > 0, 'a child process');
      await sleep(1_200);
      assert.deepEqual(
        h
          .widgets()
          .filter(isFactory)
          .map((call) => call.key),
        [],
        'a widget factory was set outside TUI mode',
      );
      await h.endSession();
      await h.noProcess();
    });
  }
});

describe('agent rows for the footer', () => {
  /** Records every source the extension publishes on the shared bus. */
  function sources(h: Harness): AgentRowsSource[] {
    const seen: AgentRowsSource[] = [];
    h.events.on(AGENT_ROWS_SOURCE, (data) => {
      if (isAgentRowsSource(data)) seen.push(data);
    });
    return seen;
  }

  function attachHost(h: Harness) {
    const host = {
      renders: 0,
      requestRender() {
        host.renders++;
      },
    };
    h.events.emit(AGENT_ROWS_HOST, host);
    return host;
  }

  const shownWidget = (h: Harness) => h.widgets().some((call) => call.content !== undefined);

  it('publishes a rows source on session start', async () => {
    const h = harness();
    const seen = sources(h);
    h.load();
    await h.start();
    assert.ok(seen.length >= 1, 'a source was published');
    assert.deepEqual(seen.at(-1)!.rows(Date.now()).rows, []);
    await h.endSession();
  });

  it('publishes its source again when a host attaches, whatever the load order', async () => {
    const h = harness();
    const seen = sources(h);
    h.load();
    await h.start();
    const before = seen.length;
    attachHost(h);
    assert.equal(seen.length, before + 1);
    await h.endSession();
  });

  it('gives the host its runs instead of setting the widget while a host is attached in TUI mode', async () => {
    const h = harness({ scenario: 'hang' });
    const seen = sources(h);
    h.load();
    await h.start();
    const host = attachHost(h);
    await startBackground(h, 'Find auth code');
    await waitFor(() => host.renders > 0, 'a host render request');
    const { rows, hidden, hint } = seen.at(-1)!.rows(Date.now());
    assert.equal(rows.length, 1);
    assert.equal(hidden, 0);
    assert.equal(rows[0]!.type, 'general-purpose');
    assert.match(rows[0]!.description, /^Find auth code/);
    assert.equal(hint, 'ctrl+alt+down agents');
    await sleep(1_200);
    assert.equal(shownWidget(h), false, 'the widget was set while a host was attached');
    await h.endSession();
    await h.noProcess();
  });

  it('requests a host render on each blink tick while a settled run is shown, with no run events', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    try {
      const h = harness({ stubOptions: { finalText: 'done' } });
      h.load();
      await h.start();
      const host = attachHost(h);
      const result = await callAgent(h, { description: 'Map the routes', prompt: 'p', subagent_type: 'general-purpose' });
      assert.equal(result.details?.status, 'completed');
      await h.noProcess();
      // Let every coalesced run event land, then check that nothing but the blink timer requests a render.
      await sleep(500);
      const settled = host.renders;
      await sleep(500);
      assert.equal(host.renders, settled, 'a render request came without a blink tick');
      mock.timers.tick(1_000);
      assert.ok(host.renders > settled, 'no render request on the blink tick');
      const ticked = host.renders;
      mock.timers.tick(1_000);
      assert.ok(host.renders > ticked, 'no render request on the next blink tick');
      await h.endSession();
    } finally {
      mock.timers.reset();
    }
  });

  it('gives the host the model the child reports for a run started without a model', async () => {
    const h = harness({ scenario: 'hang', stubOptions: { model: { provider: 'stub', id: 'stub-model', contextWindow: 99 } } });
    const seen = sources(h);
    h.load();
    await h.start();
    attachHost(h);
    await startBackground(h, 'Find auth code');
    await waitFor(() => seen.at(-1)!.rows(Date.now()).rows.length === 1, 'the run in the source');
    await waitFor(() => seen.at(-1)!.rows(Date.now()).rows[0]?.contextWindow === 99, 'the child reported its model');
    assert.equal(seen.at(-1)!.rows(Date.now()).rows[0]?.model, 'stub-model');
    await h.endSession();
    await h.noProcess();
  });

  it('clears a shown widget when a host attaches', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    attachHost(h);
    await waitFor(() => h.lastWidget()?.content === undefined, 'widget cleared', { timeoutMs: 3_000 });
    await h.endSession();
    await h.noProcess();
  });

  it('sets the widget again when the host detaches', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    attachHost(h);
    await startBackground(h, 'Find auth code');
    await sleep(1_200);
    assert.equal(shownWidget(h), false);
    h.events.emit(AGENT_ROWS_HOST, undefined);
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run', { timeoutMs: 3_000 });
    assert.equal(h.lastWidget()?.options?.placement, 'belowEditor');
    await h.endSession();
    await h.noProcess();
  });

  it('keeps the widget in RPC mode with a host attached', async () => {
    const h = harness({ scenario: 'hang', mode: 'rpc' });
    h.load();
    await h.start();
    attachHost(h);
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    await h.endSession();
    await h.noProcess();
  });

  it('gives no rows and reads neither pi nor ctx once its session ended', async () => {
    const h = harness({ scenario: 'hang' });
    const seen = sources(h);
    h.load();
    await h.start();
    attachHost(h);
    await startBackground(h, 'Find auth code');
    await waitFor(() => seen.at(-1)!.rows(Date.now()).rows.length === 1, 'the run in the source');
    const source = seen.at(-1)!;
    await h.endSession();
    await h.noProcess();
    const accesses = h.accessesAfterEnd.length;
    assert.deepEqual(source.rows(Date.now()).rows, []);
    assert.equal(h.accessesAfterEnd.length, accesses, `accessed ${h.accessesAfterEnd.slice(accesses).join(', ')}`);
  });

  it('draws run strings on one line', async () => {
    const h = harness({ scenario: 'hang' });
    const seen = sources(h);
    h.load();
    await h.start();
    attachHost(h);
    await startBackground(h, 'Find\x1b[2J auth\ncode');
    await waitFor(() => seen.at(-1)!.rows(Date.now()).rows.length === 1, 'the run in the source');
    const [row] = seen.at(-1)!.rows(Date.now()).rows;
    for (const field of [row!.type, row!.description, row!.status, row!.model ?? '', row!.elapsed ?? '']) {
      assert.doesNotMatch(field, /[\u0000-\u001f\u007f-\u009f]/, JSON.stringify(field));
    }
    await h.endSession();
    await h.noProcess();
  });

  describe('run selection from the navigate key', () => {
    const SELECTION_HINT = '↑↓ select · enter open · x stop · b background · esc back';
    const NO_RUNS = 'No running or recent subagents to select; /agents lists every run.';
    const rowsOf = (seen: AgentRowsSource[]) => seen.at(-1)!.rows(Date.now());
    const selectedOf = (seen: AgentRowsSource[]) => rowsOf(seen).rows.map((row) => row.selected === true);

    /** A session with a footer host and `count` hanging background runs shown in it. */
    async function withRuns(count: number, options: HarnessOptions = {}) {
      const h = harness({ scenario: 'hang', ...options });
      const seen = sources(h);
      h.load();
      await h.start();
      const host = attachHost(h);
      for (let i = 1; i <= count; i++) await startBackground(h, `Task ${i}`);
      await waitFor(() => rowsOf(seen).rows.length === count, 'the runs in the source');
      return { h, seen, host };
    }

    async function pressNavigate(h: Harness): Promise<CustomCall> {
      const opened = h.customCalls.length;
      void h.shortcuts.get('ctrl+alt+down')!.handler(h.ctx);
      await waitFor(() => h.customCalls[opened]?.component !== undefined, 'selection component');
      return h.customCalls[opened]!;
    }

    it('registers ctrl+alt+down by default, with a description', async () => {
      const h = harness();
      h.load();
      await h.start();
      assert.equal(h.shortcuts.get('ctrl+alt+down')?.description, 'Select a subagent run in the footer');
    });

    it('registers the key from settings.subagents.navigateShortcut', async () => {
      const h = harness({ settings: { subagents: { navigateShortcut: 'shift+down' } } });
      h.load();
      await h.start();
      assert.deepEqual([...h.shortcuts.keys()].sort(), ['ctrl+alt+a', 'shift+down']);
    });

    it('registers no navigate key when settings.subagents.navigateShortcut is null', async () => {
      const h = harness({ settings: { subagents: { navigateShortcut: null } } });
      h.load();
      await h.start();
      assert.deepEqual([...h.shortcuts.keys()], ['ctrl+alt+a']);
    });

    it('registers one key, and warns, when both settings name the same key', async () => {
      const h = harness({ settings: { subagents: { shortcut: 'f6', navigateShortcut: 'F6' } } });
      h.load();
      await h.start();
      assert.deepEqual([...h.shortcuts.keys()], ['f6']);
      assert.deepEqual(
        h.notices.filter((notice) => notice.message.includes('navigateShortcut')),
        [
          {
            message: 'Setting subagents.navigateShortcut must differ from subagents.shortcut; no navigation key is bound.',
            type: 'warning',
          },
        ],
      );
      void h.shortcuts.get('f6')!.handler(h.ctx);
      await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
      assert.match(h.customCalls[0].component!.render(160).join('\n'), /Agents/);
    });

    it('hints at the panel key when no navigate key is bound, and at nothing when neither is', async () => {
      const panelOnly = await withRuns(1, { settings: { subagents: { navigateShortcut: null } } });
      assert.equal(rowsOf(panelOnly.seen).hint, 'ctrl+alt+a agents');
      await panelOnly.h.endSession();
      const neither = await withRuns(1, { settings: { subagents: { navigateShortcut: null, shortcut: null } } });
      assert.equal(rowsOf(neither.seen).hint, undefined);
      await neither.h.endSession();
      await panelOnly.h.noProcess();
      await neither.h.noProcess();
    });

    it('opens a zero-line overlay that selects the first row, and marks that row in the source', async () => {
      const { h, seen, host } = await withRuns(2);
      const rendersBefore = host.renders;
      const call = await pressNavigate(h);
      assert.deepEqual(call.options, { overlay: true });
      assert.deepEqual(call.component!.render(160), []);
      assert.deepEqual(selectedOf(seen), [true, false]);
      assert.equal(rowsOf(seen).hint, SELECTION_HINT);
      assert.ok(host.renders > rendersBefore, 'the footer was asked to draw the selection');
      await h.endSession();
      await h.noProcess();
    });

    it('moves the mark with the arrow keys and removes it when the selection closes', async () => {
      const { h, seen, host } = await withRuns(2);
      const call = await pressNavigate(h);
      const moved = host.renders;
      call.component!.handleInput!(UI_KEYS.down);
      assert.deepEqual(selectedOf(seen), [false, true]);
      assert.ok(host.renders > moved, 'the footer was asked to draw the moved selection');
      call.component!.handleInput!(UI_KEYS.escape);
      assert.equal(call.closed, true);
      assert.deepEqual(selectedOf(seen), [false, false]);
      assert.equal(rowsOf(seen).hint, 'ctrl+alt+down agents');
      await h.endSession();
      await h.noProcess();
    });

    it('returns to the prompt on a typed character, without pasting it into the editor', async () => {
      const { h, seen } = await withRuns(2);
      const call = await pressNavigate(h);
      call.component!.handleInput!('h');
      assert.equal(call.closed, true);
      assert.deepEqual(call.result, { action: 'close' });
      await sleep(50);
      assert.deepEqual(h.pasted, [], 'a paste is not a key press: the editor would space a leading / and open no menu');
      assert.deepEqual(selectedOf(seen), [false, false]);
      assert.equal(h.customCalls.length, 1, 'nothing else opens');
      await h.endSession();
      await h.noProcess();
    });

    it('closes the selection when the footer stops drawing the runs', async () => {
      const { h } = await withRuns(1);
      // A run is listed before its process starts.
      await waitFor(() => h.pids.length === 1, 'the child process');
      const call = await pressNavigate(h);
      h.events.emit(AGENT_ROWS_HOST, undefined);
      await waitFor(() => call.closed, 'the selection closed');
      assert.deepEqual(call.result, { action: 'close' });
      assert.deepEqual(h.pids.map(isAlive), [true], 'the run is untouched');
      await h.endSession();
      await h.noProcess();
    });

    it('reopens the selection on the first row when the viewed run left the footer meanwhile', async () => {
      const { h, seen } = await withRuns(2);
      const first = await pressNavigate(h);
      first.component!.handleInput!(UI_KEYS.down);
      first.component!.handleInput!('x');
      await waitFor(() => rowsOf(seen).rows[1]?.status === 'stopped', 'the second run stopped');
      first.component!.handleInput!(UI_KEYS.enter);
      await waitFor(() => h.customCalls[1]?.component !== undefined, 'viewer component');
      h.advanceClock(31_000);
      await waitFor(() => rowsOf(seen).rows.length === 1, 'the stopped run left the footer', { timeoutMs: 5_000 });
      h.customCalls[1].component!.handleInput!(UI_KEYS.escape);
      await waitFor(() => h.customCalls[2]?.component !== undefined, 'selection component again');
      assert.deepEqual(selectedOf(seen), [true]);
      await h.endSession();
      await h.noProcess();
    });

    it('gives each key the action the current settings name after a reload swapped them', async () => {
      const settings = { subagents: { shortcut: 'f5', navigateShortcut: 'f6' } };
      const h = harness({ settings });
      h.load();
      await h.start();
      settings.subagents = { shortcut: 'f6', navigateShortcut: 'f5' };
      await h.emit('session_start', { reason: 'reload' });
      attachHost(h);
      await h.shortcuts.get('f5')!.handler(h.ctx);
      assert.deepEqual(h.notices.at(-1), { message: NO_RUNS, type: 'info' });
      assert.equal(h.customCalls.length, 0);
      void h.shortcuts.get('f6')!.handler(h.ctx);
      await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
      assert.match(h.customCalls[0].component!.render(160).join('\n'), /Agents/);
    });

    it('says so, and opens nothing, when the footer shows no run', async () => {
      const h = harness();
      h.load();
      await h.start();
      attachHost(h);
      await h.shortcuts.get('ctrl+alt+down')!.handler(h.ctx);
      assert.deepEqual(h.notices, [{ message: NO_RUNS, type: 'info' }]);
      assert.equal(h.customCalls.length, 0);
    });

    it('opens the panel instead when no footer draws the runs', async () => {
      const h = harness({ scenario: 'hang' });
      h.load();
      await h.start();
      await startBackground(h, 'Task 1');
      const call = await pressNavigate(h);
      assert.notEqual(call.options?.overlay, true, 'the panel sits in the editor slot');
      assert.match(call.component!.render(160).join('\n'), /Agents/);
      await h.endSession();
      await h.noProcess();
    });

    it('opens the transcript of the selected run, then returns the selection to that run', async () => {
      const { h, seen } = await withRuns(2);
      const call = await pressNavigate(h);
      call.component!.handleInput!(UI_KEYS.down);
      call.component!.handleInput!(UI_KEYS.enter);
      assert.equal(call.closed, true);
      await waitFor(() => h.customCalls[1]?.component !== undefined, 'viewer component');
      assert.deepEqual(h.customCalls[1].options, VIEWER_OVERLAY);
      assert.match(h.customCalls[1].component!.render(160).join('\n'), /Task 2/);
      assert.deepEqual(selectedOf(seen), [false, false], 'no row is marked while the viewer is open');
      h.customCalls[1].component!.handleInput!(UI_KEYS.escape);
      await waitFor(() => h.customCalls[2]?.component !== undefined, 'selection component again');
      assert.deepEqual(h.customCalls[2].options, { overlay: true });
      assert.deepEqual(selectedOf(seen), [false, true]);
      await h.endSession();
      await h.noProcess();
    });

    it('stops the selected run with x and closes once the footer shows no run', async () => {
      const { h, seen } = await withRuns(1);
      const call = await pressNavigate(h);
      call.component!.handleInput!('x');
      await waitFor(() => rowsOf(seen).rows[0]?.status === 'stopped', 'the run stopped');
      assert.equal(call.closed, false, 'a run that just ended is still shown and selected');
      assert.deepEqual(selectedOf(seen), [true]);
      h.advanceClock(31_000);
      await waitFor(() => call.closed, 'the selection closed', { timeoutMs: 5_000 });
      assert.deepEqual(call.result, { action: 'close' });
      await h.endSession();
      await h.noProcess();
    });

    it('closes the selection when the session ends', async () => {
      const { h, seen } = await withRuns(1);
      const call = await pressNavigate(h);
      const source = seen.at(-1)!;
      await h.endSession();
      await h.noProcess();
      assert.deepEqual(source.rows(Date.now()).rows, []);
      const stopped = h.pids.length;
      call.component!.handleInput!('x');
      call.component!.handleInput!(UI_KEYS.enter);
      await sleep(100);
      assert.equal(h.customCalls.length, 1, 'no viewer opens from an ended session');
      assert.equal(h.pids.length, stopped);
    });
  });
});

describe('agents panel shortcut', () => {
  it('registers ctrl+alt+a by default, which opens the panel inline', async () => {
    const h = harness();
    h.load();
    await h.start();
    assert.deepEqual([...h.shortcuts.keys()].sort(), ['ctrl+alt+a', 'ctrl+alt+down']);
    const shortcut = h.shortcuts.get('ctrl+alt+a')!;
    assert.equal(shortcut.description, 'Open the agents panel');
    void shortcut.handler(h.ctx);
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    assert.notEqual(h.customCalls[0].options?.overlay, true, 'the panel sits in the editor slot, not an overlay');
    assert.match(h.customCalls[0].component!.render(160).join('\n'), /Agents/);
    h.customCalls[0].component!.handleInput!(UI_KEYS.escape);
    assert.equal(h.customCalls[0].closed, true);
  });

  it('registers the key from settings.subagents.shortcut', async () => {
    const h = harness({ settings: { subagents: { shortcut: 'ctrl+shift+g' } } });
    h.load();
    await h.start();
    assert.deepEqual([...h.shortcuts.keys()].sort(), ['ctrl+alt+down', 'ctrl+shift+g']);
  });

  it('registers no panel shortcut when settings.subagents.shortcut is null', async () => {
    const h = harness({ settings: { subagents: { shortcut: null } } });
    h.load();
    await h.start();
    assert.deepEqual([...h.shortcuts.keys()], ['ctrl+alt+down']);
    assert.ok(h.commands.has('agents'), '/agents still opens the panel');
  });
});

describe('/agents', () => {
  it('is registered with a description', async () => {
    const h = harness();
    h.load();
    await h.start();
    assert.equal(typeof h.commands.get('agents')?.description, 'string');
  });

  it('opens the panel without arguments, listing the session runs', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    const closed = h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    assert.notEqual(h.customCalls[0].options?.overlay, true);
    assert.match(h.customCalls[0].component!.render(160).join('\n'), /Find auth code/);
    h.customCalls[0].component!.handleInput!(UI_KEYS.escape);
    await closed;
    await sleep(50);
    assert.equal(h.customCalls.length, 1, 'Esc closes the panel and opens nothing else');
    await h.endSession();
    await h.noProcess();
  });

  it('opens the transcript viewer overlay from the panel, and Esc there returns to the panel', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    const older = await startBackground(h, 'Older task');
    await startBackground(h, 'Newer task');
    const closed = h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    const panel = h.customCalls[0].component!;
    panel.handleInput!(UI_KEYS.down);
    assert.equal(panel.selectedAgentId, older);
    panel.handleInput!(UI_KEYS.enter);

    await waitFor(() => h.customCalls[1]?.component !== undefined, 'viewer component');
    assert.deepEqual(h.customCalls[1].options, VIEWER_OVERLAY);
    assert.match(h.customCalls[1].component!.render(160).join('\n'), /Older task/);
    h.customCalls[1].component!.handleInput!(UI_KEYS.escape);

    await waitFor(() => h.customCalls[2]?.component !== undefined, 'panel reopened');
    assert.notEqual(h.customCalls[2].options?.overlay, true);
    assert.equal(h.customCalls[2].component!.selectedAgentId, older, 'the panel keeps the viewed run selected');
    h.customCalls[2].component!.handleInput!(UI_KEYS.escape);
    await closed;
    assert.equal(h.customCalls.length, 3);
    await h.endSession();
    await h.noProcess();
  });

  it('opens the panel and the viewer without reporting pi as blocked, since they browse rather than ask', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Browse task');
    const closed = h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    assert.equal(h.customCalls[0].options?.blocked, undefined, 'the panel passes no blocked option');
    h.customCalls[0].component!.handleInput!(UI_KEYS.enter);

    await waitFor(() => h.customCalls[1]?.component !== undefined, 'viewer component');
    assert.equal(h.customCalls[1].options?.blocked, undefined, 'the viewer passes no blocked option');
    h.customCalls[1].component!.handleInput!(UI_KEYS.escape);

    await waitFor(() => h.customCalls[2]?.component !== undefined, 'panel reopened');
    h.customCalls[2].component!.handleInput!(UI_KEYS.escape);
    await closed;
    await h.endSession();
    await h.noProcess();
  });

  it('opens neither the panel nor the viewer in RPC mode', async () => {
    const h = harness({ mode: 'rpc' });
    h.load();
    await h.start();
    await h.agents('');
    assert.deepEqual(h.customCalls, []);
  });

  it('list prints every definition with where it came from, and invalid files', async () => {
    const h = harness({
      projectAgents: {
        'reviewer.md': definitionFile('ui-test-reviewer', 'Reviews diffs for the UI tests.'),
        'broken.md': '---\nname: ui-test-broken\n---\n\nNo description.\n',
      },
    });
    h.load();
    await h.start();
    h.notices.length = 0;
    await h.agents('list');
    const text = h.noticeText();
    assert.match(text, /ui-test-reviewer.*project/);
    assert.match(text, /explore.*built-in/);
    assert.match(text, /general-purpose.*built-in/);
    assert.match(text, /broken\.md/, 'an invalid definition file is reported');
    assert.deepEqual(h.customCalls, []);
  });

  describe('a definition that loads with an ignored field', () => {
    const THINKING_REASON = 'invalid "thinking": expected one of off, minimal, low, medium, high, xhigh, max';
    const warned = '---\nname: ui-test-warned\ndescription: Loads with a notice.\nthinking: High\n---\n\nBody.\n';
    const broken = '---\nname: ui-test-broken\n---\n\nNo description.\n';

    it('list reports it under definition warnings, apart from invalid files', async () => {
      const h = harness({ projectAgents: { 'warned.md': warned, 'broken.md': broken } });
      h.load();
      await h.start();
      h.notices.length = 0;
      await h.agents('list');
      const lines = h.noticeText().split('\n');
      assert.ok(
        lines.some((line) => /^ {2}ui-test-warned \(project, .*warned\.md\): Loads with a notice\.$/.test(line)),
        'the definition is listed',
      );
      const invalid = lines.indexOf('Invalid definition files:');
      const warnings = lines.indexOf('Definition warnings:');
      assert.ok(invalid > 0 && warnings > invalid, lines.join('\n'));
      assert.equal(lines.length, warnings + 2, 'one warning line ends the list');
      assert.equal(warnings - invalid, 2, 'one invalid file line');
      assert.match(lines[invalid + 1], /^ {2}.*broken\.md: /);
      assert.equal(lines[warnings + 1], `  ${join(h.agentsDir, 'warned.md')}: ${THINKING_REASON}`);
    });

    it('list prints no invalid-files heading when every definition loaded', async () => {
      const h = harness({ projectAgents: { 'warned.md': warned } });
      h.load();
      await h.start();
      h.notices.length = 0;
      await h.agents('list');
      const lines = h.noticeText().split('\n');
      assert.equal(lines.includes('Invalid definition files:'), false, lines.join('\n'));
      assert.deepEqual(lines.slice(-2), ['Definition warnings:', `  ${join(h.agentsDir, 'warned.md')}: ${THINKING_REASON}`]);
    });

    it('reload counts it as a definition warning, not an invalid file', async () => {
      const h = harness({ projectAgents: { 'warned.md': warned } });
      h.load();
      await h.start();
      h.notices.length = 0;
      await h.agents('reload');
      const last = h.notices.at(-1);
      assert.match(last?.message ?? '', /^Reloaded \d+ agent definitions; 1 definition warnings\.$/);
      assert.equal(last?.type, 'warning');

      writeFileSync(join(h.agentsDir, 'broken.md'), broken);
      await h.agents('reload');
      assert.match(h.notices.at(-1)?.message ?? '', /^Reloaded \d+ agent definitions; 1 invalid files; 1 definition warnings\.$/);
    });

    it('is reported at startup as loaded with a warning, not as invalid', async () => {
      const h = harness({ projectAgents: { 'warned.md': warned } });
      h.load();
      await h.start();
      const about = h.notices.filter((notice) => notice.message.includes('warned.md'));
      assert.deepEqual(about, [
        { message: `Agent definition ${join(h.agentsDir, 'warned.md')} loaded with a warning: ${THINKING_REASON}`, type: 'warning' },
      ]);
    });
  });

  it('reload re-reads the definition files', async () => {
    const h = harness({ stubOptions: { finalText: 'reviewed' } });
    h.load();
    await h.start();
    writeFileSync(join(h.agentsDir, 'late.md'), definitionFile('ui-test-late', 'Added after the session started.'));
    h.notices.length = 0;
    await h.agents('list');
    assert.doesNotMatch(h.noticeText(), /ui-test-late/, 'definitions are read at session start, not on every list');

    await h.agents('reload');
    h.notices.length = 0;
    await h.agents('list');
    assert.match(h.noticeText(), /ui-test-late.*project/);
    const result = await callAgent(h, { description: 'Use the new agent', prompt: 'p', subagent_type: 'ui-test-late' });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.details?.status, 'completed');
    await h.endSession();
    await h.noProcess();
  });

  it('stop <id> stops that run and leaves no child process', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    const stopped = await startBackground(h, 'Stop me');
    const kept = await startBackground(h, 'Keep me');
    await waitFor(() => h.pids.length === 2, 'both children spawned');
    await h.agents(`stop ${stopped}`);
    await waitFor(() => !isAlive(h.pids[0]!), 'stopped child exited', { timeoutMs: 15_000 });
    assert.ok(isAlive(h.pids[1]!), 'the other run keeps running');
    await waitFor(() => h.sent.some((m) => m.details?.agentId === stopped && m.details?.status === 'stopped'), 'stopped notification');
    assert.ok(!h.sent.some((m) => m.details?.agentId === kept));
    await h.endSession();
    await h.noProcess();
  });

  it('stop all stops every run and leaves no child process', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'First');
    await startBackground(h, 'Second');
    await waitFor(() => h.pids.length === 2, 'both children spawned');
    await h.agents('stop all');
    await h.noProcess();
    await waitFor(() => h.sent.filter((m) => m.details?.status === 'stopped').length === 2, 'two stopped notifications');
    await h.endSession();
  });

  it('stop with an unknown id reports it and stops nothing', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Keep me');
    await waitFor(() => h.pids.length === 1, 'child spawned');
    h.notices.length = 0;
    await h.agents('stop no-such-agent');
    assert.match(h.noticeText(), /no-such-agent/);
    await sleep(200);
    assert.ok(isAlive(h.pids[0]!));
    await h.endSession();
    await h.noProcess();
  });

  it('reports usage for an unknown subcommand', async () => {
    const h = harness();
    h.load();
    await h.start();
    h.notices.length = 0;
    await h.agents('frobnicate');
    const text = h.noticeText();
    assert.match(text, /list/);
    assert.match(text, /reload/);
    assert.match(text, /stop/);
    assert.deepEqual(h.customCalls, []);
  });
});

/**
 * A theme whose `fg` throws once armed, the way a render fails when a module it calls is
 * mismatched after pi updates the package in place.
 */
function faultyTheme() {
  const failure = new TypeError('(0 , _format.displayText) is not a function');
  const theme = {
    ...plainTheme,
    armed: false,
    fg(color: string, text: string): string {
      if (theme.armed) throw failure;
      return plainTheme.fg(color, text);
    },
  };
  return theme;
}

function assertRendersNothing(component: Rendered, frames: number, when: string): void {
  for (let frame = 0; frame < frames; frame++) {
    let lines: unknown;
    assert.doesNotThrow(
      () => {
        lines = component.render(160);
      },
      `${when}: frame ${frame + 1} must not throw out of render`,
    );
    assert.deepEqual(lines, [], `${when}: frame ${frame + 1} renders nothing`);
  }
}

const errorNotices = (h: Harness) => h.notices.filter((notice) => notice.type === 'error');

interface FaultyOverlay {
  h: Harness;
  theme: ReturnType<typeof faultyTheme>;
  call: CustomCall;
  /** Customs `ctx.ui.custom` received once the overlay is open. */
  opened: number;
  /** A key the component acts on: Enter opens the viewer from the panel, Escape returns from the viewer to the panel. */
  key: string;
}

const FAULTY_OVERLAYS: Array<{ name: string; open(options?: HarnessOptions): Promise<FaultyOverlay> }> = [
  {
    name: 'transcript viewer',
    async open(options = {}) {
      const theme = faultyTheme();
      const h = harness({ scenario: 'hang', theme, ...options });
      h.load();
      await h.start();
      await startBackground(h, 'Viewed task');
      void h.agents('');
      await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
      h.customCalls[0].component!.handleInput!(UI_KEYS.enter);
      await waitFor(() => h.customCalls[1]?.component !== undefined, 'viewer component');
      assert.deepEqual(h.customCalls[1].options, VIEWER_OVERLAY);
      return { h, theme, call: h.customCalls[1], opened: 2, key: UI_KEYS.escape };
    },
  },
  {
    name: 'agents panel',
    async open(options = {}) {
      const theme = faultyTheme();
      const h = harness({ scenario: 'hang', theme, ...options });
      h.load();
      await h.start();
      await startBackground(h, 'Listed task');
      void h.agents('');
      await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
      return { h, theme, call: h.customCalls[0], opened: 1, key: UI_KEYS.enter };
    },
  },
];

/**
 * Disposes the mounted component as pi's `resetExtensionUI` does on /reload: before session_shutdown, so the
 * generation is still valid, and without calling the factory's `done`.
 */
function hostReset({ call }: FaultyOverlay): void {
  call.component!.dispose!();
}

/** Renders one frame with the theme armed, so the component throws from render. */
function renderFailing({ theme, call }: FaultyOverlay): void {
  theme.armed = true;
  try {
    assertRendersNothing(call.component!, 1, 'the failing frame');
  } finally {
    theme.armed = false;
  }
}

describe('a component that throws from render', () => {
  for (const overlay of FAULTY_OVERLAYS) {
    describe(overlay.name, () => {
      it('renders nothing from then on, closes once, and reports the error once', async () => {
        const o = await overlay.open();
        o.theme.armed = true;
        assertRendersNothing(o.call.component!, 3, 'while the theme throws');
        o.theme.armed = false;
        assertRendersNothing(o.call.component!, 2, 'after the theme recovers, before the close');
        await waitFor(() => o.call.closed, 'overlay closed');
        assertRendersNothing(o.call.component!, 2, 'after the close');
        await sleep(50);

        assert.equal(o.call.doneCalls, 1, 'done is called exactly once');
        assert.equal(o.call.result, undefined);
        assert.equal(o.h.customCalls.length, o.opened, 'closing the failed overlay opens nothing else');
        assert.equal(errorNotices(o.h).length, 1, `one error notice, got: ${JSON.stringify(o.h.notices)}`);
        assert.ok(errorNotices(o.h)[0].message.length > 0);
        await o.h.endSession();
        await o.h.noProcess();
      });

      it('ignores input after the failure', async () => {
        const o = await overlay.open();
        renderFailing(o);
        assert.doesNotThrow(() => o.call.component!.handleInput!(o.key), 'input before the deferred close');
        await waitFor(() => o.call.closed, 'overlay closed');
        assert.doesNotThrow(() => o.call.component!.handleInput!(o.key), 'input after the close');
        await sleep(200);

        assert.equal(o.call.result, undefined, 'the component did not finish from the ignored input');
        assert.equal(o.h.customCalls.length, o.opened, 'the ignored input opened nothing');
        assert.equal(o.call.doneCalls, 1);
        await o.h.endSession();
        await o.h.noProcess();
      });

      it('still closes when notify throws', async () => {
        const o = await overlay.open({ notifyThrows: true });
        renderFailing(o);
        await waitFor(() => o.call.closed, 'overlay closed');
        await sleep(50);

        assert.equal(o.call.doneCalls, 1, 'done is called exactly once');
        assert.equal(errorNotices(o.h).length, 1, 'the notice was attempted once');
        await o.h.endSession();
        await o.h.noProcess();
      });

      it('does not close an overlay the session tore down before the deferred close ran', async () => {
        const o = await overlay.open();
        renderFailing(o);
        // session_shutdown ends the generation synchronously, before the close queued by the failing render runs.
        const ended = o.h.endSession();
        await ended;
        await sleep(50);

        assert.equal(o.call.doneCalls, 0, 'done is not called after teardown');
        assert.equal(errorNotices(o.h).length, 1, 'only the notice from before the teardown');
        await o.h.noProcess();
      });

      it('does not close an overlay the host disposed before the deferred close ran', async () => {
        const o = await overlay.open();
        renderFailing(o);
        hostReset(o);
        await sleep(50);

        assert.equal(o.call.doneCalls, 0, 'done is not called after the host disposed the component');
        assert.equal(errorNotices(o.h).length, 1, 'only the notice from before the reset');
        await o.h.endSession();
        await o.h.noProcess();
      });

      it('does not close a working overlay after the host disposed it', async () => {
        const o = await overlay.open();
        hostReset(o);
        await sleep(50);

        assert.equal(o.call.doneCalls, 0, 'done is not called after the host disposed the component');
        assert.deepEqual(errorNotices(o.h), []);
        await o.h.endSession();
        await o.h.noProcess();
      });

      it('neither notifies nor closes when the first failure comes after teardown', async () => {
        const o = await overlay.open();
        await o.h.endSession();
        renderFailing(o);
        await sleep(50);

        assert.equal(o.call.doneCalls, 0, 'done is not called after teardown');
        assert.deepEqual(errorNotices(o.h), [], 'no notice after teardown');
        assert.deepEqual(o.h.accessesAfterEnd, []);
        await o.h.noProcess();
      });
    });
  }
});

describe('UI after session_shutdown', () => {
  it('makes no pi, ctx, or UI call once the session has ended', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget()) !== undefined, 'widget shown');
    void h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    const panel = h.customCalls[0].component!;

    await h.endSession();
    h.invalidate();
    const widgetCount = h.widgetCalls.length;
    panel.handleInput!(UI_KEYS.enter);
    await h.noProcess();
    await sleep(1_500);
    assert.equal(h.customCalls.length, 1, 'no viewer opens from a stale session');
    assert.equal(h.widgetCalls.length, widgetCount, 'no widget update after the end');
    assert.deepEqual(h.accessesAfterEnd, []);
  });

  it('leaves the widget and commands to the new generation after session replacement', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Old session run');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Old session run') === true, 'widget shown');
    await h.emit('session_start', { reason: 'new' });
    await h.noProcess();
    await sleep(1_200);
    assert.doesNotMatch(widgetText(h.lastWidget()) ?? '', /Old session run/, 'the replaced generation’s runs are not shown');
    const closed = h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'panel component');
    assert.doesNotMatch(h.customCalls[0].component!.render(160).join('\n'), /Old session run/);
    h.customCalls[0].component!.handleInput!(UI_KEYS.escape);
    await closed;
  });
});
