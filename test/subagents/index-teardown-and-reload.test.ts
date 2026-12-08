import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { plainTheme } from './fixtures/pi-stubs.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { registerIndexUiStubs, UI_KEYS, uiKeybindings } from './fixtures/index-ui-stubs.ts';
import { SUBAGENT_TOOL_ANNOTATIONS } from './fixtures/tool-annotations.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerIndexUiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const STALE = 'This extension ctx is stale after session replacement or reload.';
const SUBAGENT_TOOLS = ['Agent', 'SendMessage', 'TaskStop'];

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Resolves with `undefined` when the promise does not settle within `ms`. */
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise.then((value) => ({ value })), sleep(ms).then(() => undefined)]);

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { agentId?: string };
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  promptGuidelines?: string[];
  promptSnippet?: string;
  defaultActive?: boolean;
  annotations?: unknown;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface Component {
  render(width: number): string[];
  handleInput?(data: string): void;
  dispose?(): void;
}

interface CustomCall {
  component: Component | undefined;
  disposed: number;
  closed: boolean;
}

interface DialogCall {
  method: string;
  args: unknown[];
  signal: AbortSignal | undefined;
}

interface HarnessOptions {
  scenario?: string;
  settings?: Record<string, unknown>;
  answer?: (call: DialogCall) => Promise<unknown>;
}

function harness(options: HarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'index-teardown-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentsDir = join(cwd, '.pi', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  const recordFile = join(root, 'received.jsonl');

  const registered = captureRegistrations<{ tool: RegisteredTool; command: { handler: (args: string, ctx: unknown) => Promise<void> } }>();
  const { tools, commands } = registered;
  const registrations: RegisteredTool[] = [];
  const customCalls: CustomCall[] = [];
  const dialogs: DialogCall[] = [];
  const renderRequests = { count: 0 };
  const notices: string[] = [];
  let active = ['read', 'bash', 'grep'];

  let ended = false;
  let stale = false;
  const accessesAfterEnd: string[] = [];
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

  const noop = () => {};
  const {
    pi: rawPi,
    emit: emitEvent,
    emitPartial: emitPartialEvent,
  } = fakePi({
    events: fakeEvents(),
    // As documented: registering a tool activates it unless it sets defaultActive: false.
    ...registered.members,
    registerTool(definition) {
      const tool = registered.tool(definition);
      registrations.push(tool);
      if (tool.defaultActive !== false && !active.includes(tool.name)) active = [...active, tool.name];
    },
    registerEntryRenderer: noop,
    registerFlag: noop,
    sendMessage: noop,
    appendEntry: noop,
    getSettings: () => structuredClone(options.settings ?? {}),
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
  });
  const pi = guard(rawPi, 'pi');

  const fakeTui = {
    requestRender() {
      renderRequests.count++;
    },
    terminal: { rows: 30, columns: 160 },
  };
  const dialog =
    (method: string) =>
    (...args: unknown[]) => {
      const last = args.at(-1);
      const signal = last && typeof last === 'object' && 'signal' in last ? (last as { signal?: AbortSignal }).signal : undefined;
      const call = { method, args, signal };
      dialogs.push(call);
      return (options.answer ?? (() => new Promise(() => {})))(call);
    };
  const ui = {
    theme: plainTheme,
    notify: (message: string) => {
      notices.push(message);
    },
    setStatus: noop,
    setTitle: noop,
    setWorkingMessage: noop,
    setWidget: noop,
    select: dialog('select'),
    confirm: dialog('confirm'),
    input: dialog('input'),
    editor: dialog('editor'),
    // As documented: done() resolves custom() and disposes the component.
    custom(factory: (...args: unknown[]) => Component | Promise<Component>) {
      const call: CustomCall = { component: undefined, disposed: 0, closed: false };
      customCalls.push(call);
      return new Promise((resolve) => {
        const done = (value: unknown) => {
          if (call.closed) return;
          call.closed = true;
          call.component?.dispose?.();
          resolve(value);
        };
        void Promise.resolve(factory(fakeTui, plainTheme, uiKeybindings, done)).then((component) => {
          const dispose = component.dispose?.bind(component);
          component.dispose = () => {
            call.disposed++;
            dispose?.();
          };
          call.component = component;
        });
      });
    },
  };
  const ctx = guard(
    {
      cwd,
      mode: 'tui',
      hasUI: true,
      ui,
      model: { provider: 'stub', id: 'parent-model' },
      isProjectTrusted: () => true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => join(root, 'main-session.jsonl'),
        getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
        getSessionDir: () => root,
        getCwd: () => cwd,
        getEntries: () => [],
        getBranch: () => [],
      },
    },
    'ctx',
  );

  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    return proc;
  };

  const deps: SubagentsExtensionDeps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: JSON.stringify({ recordFile }),
    },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  };

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  const h = {
    agentsDir,
    tools,
    registrations,
    customCalls,
    dialogs,
    renderRequests,
    notices,
    accessesAfterEnd,
    activeTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active = [...names];
    },
    emit,
    emitPartial,
    load: () => createSubagentsExtension(deps)(pi),
    start: () => emit('session_start', { reason: 'startup' }),
    agents: (args: string) => {
      const command = commands.get('agents');
      assert.ok(command, '/agents is registered');
      return command.handler(args, ctx);
    },
    endSession: async () => {
      if (ended) return;
      await emit('session_shutdown', { reason: 'quit' });
      ended = true;
    },
    invalidate: () => {
      ended = true;
      stale = true;
    },
    received: (type: string): unknown[] => {
      let text = '';
      try {
        text = readFileSync(recordFile, 'utf8');
      } catch {
        return [];
      }
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { received?: { type?: string } })
        .filter((entry) => entry.received?.type === type);
    },
  };
  shutdowns.push(async () => {
    if (!ended) await h.endSession();
  });
  return h;
}

type Harness = ReturnType<typeof harness>;

async function startBackground(h: Harness, description: string): Promise<string> {
  const tool = h.tools.get('Agent');
  assert.ok(tool);
  const result = await tool.execute('c', { description, prompt: 'wait', run_in_background: true }, undefined, undefined, undefined);
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string');
  return agentId as string;
}

describe('registered subagent tool annotations', () => {
  it('registers Agent, SendMessage and TaskStop with their annotations', async () => {
    const h = harness();
    h.load();
    await h.start();
    for (const name of SUBAGENT_TOOLS) {
      const tool = h.tools.get(name);
      assert.ok(tool, `${name} is registered`);
      assert.deepEqual(tool.annotations, SUBAGENT_TOOL_ANNOTATIONS[name as keyof typeof SUBAGENT_TOOL_ANNOTATIONS], name);
    }
  });
});

describe('open components at session teardown', () => {
  it('disposes an open agents panel when the session shuts down', async () => {
    const h = harness();
    h.load();
    await h.start();
    void h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'the panel');
    await h.endSession();
    assert.ok(h.customCalls[0].disposed > 0, 'the panel component is disposed');
  });

  it('disposes a transcript viewer opened from the panel when the session shuts down', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    await startBackground(h, 'Hang around');
    await waitFor(() => h.received('prompt').length === 1, 'the child prompted');
    void h.agents('');
    await waitFor(() => h.customCalls[0]?.component !== undefined, 'the panel');
    h.customCalls[0].component!.handleInput!(UI_KEYS.enter);
    await waitFor(() => h.customCalls[1]?.component !== undefined, 'the viewer');
    await h.endSession();
    assert.ok(h.customCalls[1].disposed > 0, 'the viewer component is disposed');
    const before = h.renderRequests.count;
    await sleep(100);
    assert.equal(h.renderRequests.count, before, 'nothing renders after the session ended');
  });
});

describe('tool progress after the generation ends', () => {
  it('does not call onUpdate of a foreground Agent call once the session has shut down', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    let shutDown = false;
    const late: unknown[] = [];
    const tool = h.tools.get('Agent')!;
    const pending = tool.execute(
      'c',
      { description: 'Hang', prompt: 'wait' },
      undefined,
      (partial) => {
        if (shutDown) late.push(partial);
      },
      undefined,
    );
    await waitFor(() => h.received('prompt').length === 1, 'the child prompted');
    const ending = h.endSession();
    shutDown = true;
    await ending;
    await pending;
    await sleep(50);
    assert.deepEqual(late, []);
  });
});

describe('session_before_switch confirmation and teardown', () => {
  it('resolves a pending confirmation as a cancellation when the session shuts down', async () => {
    const h = harness({
      scenario: 'hang',
      // Like pi's dialog: dismissed (false) when its signal aborts, otherwise pending.
      answer: (call) => new Promise((resolve) => call.signal?.addEventListener('abort', () => resolve(false), { once: true })),
    });
    h.load();
    await h.start();
    await startBackground(h, 'One');
    const switching = h.emit('session_before_switch', { reason: 'new' });
    await waitFor(() => h.dialogs.length === 1, 'the confirmation');
    assert.ok(h.dialogs[0].signal, 'the confirmation receives an abort signal');
    await h.endSession();
    const settled = await within(switching, 1_000);
    assert.ok(settled, 'the session_before_switch handler settles after teardown');
    assert.ok(
      settled.value.some((r) => (r as { cancel?: boolean } | undefined)?.cancel === true),
      'not accepted',
    );
  });

  it('ignores an acceptance that arrives after the session has shut down', async () => {
    let accept!: (value: boolean) => void;
    const h = harness({
      scenario: 'hang',
      answer: () =>
        new Promise<boolean>((resolve) => {
          accept = resolve;
        }),
    });
    h.load();
    await h.start();
    await startBackground(h, 'One');
    const switching = h.emit('session_before_switch', { reason: 'new' });
    await waitFor(() => h.dialogs.length === 1, 'the confirmation');
    await h.endSession();
    accept(true);
    const settled = await within(switching, 1_000);
    assert.ok(settled, 'the handler settles');
    assert.ok(
      settled.value.some((r) => (r as { cancel?: boolean } | undefined)?.cancel === true),
      'stale acceptance ignored',
    );
  });
});

describe('/agents reload and the Agent tool guidance', () => {
  const guidance = (h: Harness) => (h.tools.get('Agent')?.promptGuidelines ?? []).join('\n');

  it('lists a definition added before /agents reload in the Agent prompt guidance', async () => {
    const h = harness();
    h.load();
    await h.start();
    assert.doesNotMatch(guidance(h), /reviewer/);
    writeFileSync(join(h.agentsDir, 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews diffs.\n---\nBody\n');
    await h.agents('reload');
    assert.match(guidance(h), /reviewer: Reviews diffs\./);
    await h.endSession();
  });

  it('keeps the active tool selection across /agents reload', async () => {
    const h = harness();
    h.load();
    await h.start();
    h.setActiveTools(['read', 'Agent']);
    writeFileSync(join(h.agentsDir, 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews diffs.\n---\nBody\n');
    await h.agents('reload');
    assert.deepEqual(h.activeTools().sort(), ['Agent', 'read']);
    await h.endSession();
  });

  it('keeps the subagent tools inactive across /agents reload when the extension is disabled', async () => {
    const h = harness({ settings: { subagents: { enabled: false } } });
    h.load();
    await h.start();
    assert.deepEqual(
      h.activeTools().filter((name) => SUBAGENT_TOOLS.includes(name)),
      [],
    );
    writeFileSync(join(h.agentsDir, 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews diffs.\n---\nBody\n');
    await h.agents('reload');
    assert.match(h.notices.at(-1) ?? '', /disabled/);
    assert.doesNotMatch(guidance(h), /reviewer/);
    assert.deepEqual(
      h.activeTools().filter((name) => SUBAGENT_TOOLS.includes(name)),
      [],
    );
    await h.endSession();
  });
});
