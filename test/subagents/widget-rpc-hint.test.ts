import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { markingTheme, registerIndexUiStubs, uiKeybindings } from './fixtures/index-ui-stubs.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { waitFor } from '../helpers/wait.ts';

const agentDir = mkdtempSync(join(tmpdir(), 'widget-rpc-hint-agent-dir-'));
process.env.PI_CODING_AGENT_DIR = agentDir;

registerIndexUiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { AGENTS_WIDGET_KEY } = await import('../../extensions/subagents/ui/widget.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const STALE = 'This extension ctx is stale after session replacement or reload.';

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
}

interface HarnessOptions {
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  /** pi's merged settings, as `pi.getSettings()` returns them. */
  settings?: Record<string, unknown>;
  /** Files under `<cwd>/.pi/agents/`. */
  projectAgents?: Record<string, string>;
}

const fakeTui = { requestRender() {}, terminal: { rows: 30, columns: 160 } };

/**
 * A fake pi and ctx with a recording UI. After `endSession()` every access to pi or ctx
 * is recorded; after `invalidate()` ctx and pi accessors also throw, as pi's do.
 */
function harness(options: HarnessOptions = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'widget-rpc-hint-project-'));
  tempDirs.push(cwd);
  const agentsDir = join(cwd, '.pi', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const [name, content] of Object.entries(options.projectAgents ?? {})) writeFileSync(join(agentsDir, name), content);
  const mode = options.mode ?? 'tui';
  const hasUI = mode === 'tui' || mode === 'rpc';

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

  const {
    pi: rawPi,
    emit: emitEvent,
    emitPartial: emitPartialEvent,
  } = fakePi({
    events: fakeEvents(),
    ...registering,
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
    },
    setStatus() {},
    setTitle() {},
    setWorkingMessage() {},
    setWidget(key: string, content: WidgetContent, widgetOptions?: { placement?: string }) {
      widgetCalls.push({ key, content, options: widgetOptions });
    },
    custom(factory: (...args: unknown[]) => Rendered | Promise<Rendered>, customOptions?: Record<string, unknown>) {
      const call: CustomCall = { options: customOptions, component: undefined, closed: false, result: undefined };
      customCalls.push(call);
      // RPC mode: custom() is unavailable and returns undefined; print and JSON: a no-op.
      if (mode !== 'tui') return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const done = (value: unknown) => {
          call.closed = true;
          call.result = value;
          resolve(value);
        };
        void Promise.resolve(factory(fakeTui, plainTheme, uiKeybindings, done)).then((component) => {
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
  } as SubagentsExtensionDeps;

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  const widgets = () => widgetCalls.filter((call) => call.key === AGENTS_WIDGET_KEY);

  const h = {
    cwd,
    agentsDir,
    ctx,
    tools,
    commands,
    shortcuts,
    sent,
    pids,
    widgetCalls,
    customCalls,
    notices,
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

// RPC mode has no agents panel, so a hint naming the panel shortcut would point at nothing.
describe('agents widget shortcut hint by mode', () => {
  it('omits the shortcut hint from the plain lines in RPC mode', async () => {
    const h = harness({ scenario: 'hang', mode: 'rpc' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    const content = h.lastWidget()?.content;
    assert.ok(Array.isArray(content), 'RPC widget content is a string array');
    for (const line of content) assert.doesNotMatch(line, /alt\+a|\bagents\s*$/, `RPC line without hint: ${line}`);
    await h.endSession();
    await h.noProcess();
  });

  it('omits a configured shortcut hint in RPC mode too', async () => {
    const h = harness({ scenario: 'hang', mode: 'rpc', settings: { subagents: { shortcut: 'ctrl+shift+g' } } });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    assert.doesNotMatch(widgetText(h.lastWidget())!, /ctrl\+shift\+g|\bagents\s*$/m);
    await h.endSession();
    await h.noProcess();
  });

  it('keeps the shortcut hint in TUI mode', async () => {
    const h = harness({ scenario: 'hang', mode: 'tui' });
    h.load();
    await h.start();
    await startBackground(h, 'Find auth code');
    await waitFor(() => widgetText(h.lastWidget())?.includes('Find auth code') === true, 'widget with the run');
    assert.ok(!Array.isArray(h.lastWidget()?.content), 'TUI widget content is a component factory');
    assert.match(widgetText(h.lastWidget())!, /alt\+a agents/);
    await h.endSession();
    await h.noProcess();
  });
});
