import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { importStub, plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { default: subagentsExtension, createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { SUBAGENT_RUN_ENTRY } = await import('../../extensions/subagents/registry.ts');
const piStub = await importStub<{ parseArgsCalls: string[][] }>('@earendil-works/pi-coding-agent');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const STALE = 'This extension ctx is stale after session replacement or reload.';
const NOTIFICATION_TYPE = 'subagent-notification';

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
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
  details?: { agentId?: string; status?: string; background?: boolean };
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: ToolResult) => void) | undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface SentMessage {
  message: { customType: string; content: unknown; display?: boolean; details?: Record<string, unknown> };
  options: { triggerTurn?: boolean; deliverAs?: string } | undefined;
}

type MessageRenderer = (
  message: SentMessage['message'],
  options: { expanded: boolean; outputPad: number },
  theme: typeof plainTheme,
) => { render(width: number): string[] } | undefined;

interface SpawnRecord {
  command: string;
  args: string[];
  cwd: SpawnOptions['cwd'];
  env: Record<string, string | undefined>;
}

interface HarnessOptions {
  /** stub-child.mjs scenario of every child. */
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  /** The parent's command line after the executable. */
  argv?: string[];
  env?: Record<string, string | undefined>;
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  /** A session without a session file, as with --no-session. */
  ephemeral?: boolean;
  /** Runs synchronously before each child is spawned. */
  onSpawn?: (args: readonly string[]) => void;
  /** The main session's active tools; defaults to read, bash, grep and the subagent tools. */
  activeTools?: string[];
}

/**
 * A fake pi and ctx for one extension instance. After `endSession()` every access to
 * pi or ctx is recorded; after `invalidate()` ctx and pi accessors also throw, as pi's do.
 */
function harness(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'index-test-'));
  tempDirs.push(dir);
  const recordFile = join(dir, 'received.jsonl');
  const mode = options.mode ?? 'tui';

  const registered = captureRegistrations<{ tool: RegisteredTool; renderer: MessageRenderer }>();
  const { tools, renderers } = registered;
  const sent: SentMessage[] = [];
  const entries: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const registrations: string[] = [];
  const spawns: SpawnRecord[] = [];
  const pids: number[] = [];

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

  const record = (name: string) => () => {
    registrations.push(name);
  };
  const {
    pi: rawPi,
    emit: emitEvent,
    emitPartial: emitPartialEvent,
  } = fakePi(
    {
      events: fakeEvents(),
      registerTool(definition) {
        registrations.push(`tool:${definition.name}`);
        registered.tool(definition);
      },
      registerMessageRenderer(customType, renderer) {
        registrations.push(`renderer:${customType}`);
        registered.renderer(customType, renderer);
      },
      registerCommand: record('command'),
      registerShortcut: record('shortcut'),
      registerFlag: record('flag'),
      registerEntryRenderer: record('entry-renderer'),
      sendMessage(message, sendOptions) {
        sent.push({ message: message as SentMessage['message'], options: sendOptions });
      },
      appendEntry(customType, data) {
        entries.push({ customType, data: data as Record<string, unknown> });
      },
      getSettings: () => ({}),
      getThinkingLevel: () => 'medium',
      getAllTools: () => [],
      getActiveTools: () => [...(options.activeTools ?? ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'])],
      setActiveTools() {},
    },
    { onRegister: (name) => registrations.push(`on:${name}`) },
  );
  const pi = guard(rawPi, 'pi');

  const ui = {
    notify() {},
    setStatus() {},
    setWidget() {},
    setTitle() {},
    setWorkingMessage() {},
    theme: plainTheme,
  };
  const sessionFile = join(dir, 'main-session.jsonl');
  const ctx = guard(
    {
      cwd: import.meta.dirname,
      mode,
      hasUI: mode === 'tui' || mode === 'rpc',
      ui,
      model: { provider: 'stub', id: 'parent-model' },
      isProjectTrusted: () => true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => (options.ephemeral ? undefined : sessionFile),
        getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
        getSessionDir: () => dir,
        getCwd: () => import.meta.dirname,
        getEntries: () => [],
        getBranch: () => [],
      },
    },
    'ctx',
  );

  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    spawns.push({ command, args: [...args], cwd: spawnOptions.cwd, env: { ...spawnOptions.env } });
    options.onSpawn?.(args);
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  };

  const deps: SubagentsExtensionDeps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: JSON.stringify({ recordFile, ...options.stubOptions }),
      INDEX_TEST_MARKER: 'parent-env',
      ...options.env,
    },
    argv: options.argv ?? [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
  };

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  const h = {
    deps,
    pi,
    ctx,
    tools,
    renderers,
    sent,
    entries,
    registrations,
    spawns,
    pids,
    accessesAfterEnd,
    emit,
    emitPartial,
    load: () => createSubagentsExtension(deps)(pi),
    start: () => emit('session_start', { reason: 'startup' }),
    /** Emits `session_shutdown`; afterwards every pi or ctx access counts as an access after the end. */
    endSession: async () => {
      if (ended) return;
      await emit('session_shutdown', { reason: 'quit' });
      ended = true;
    },
    /** What pi does once the replaced runtime is torn down. */
    invalidate: () => {
      ended = true;
      stale = true;
    },
    noProcess: () => waitFor(() => pids.every((pid) => !isAlive(pid)), 'no child process'),
    notifications: () => sent.filter((s) => s.message.customType === NOTIFICATION_TYPE),
    received: (): Array<Record<string, unknown>> => {
      let text = '';
      try {
        text = readFileSync(recordFile, 'utf8');
      } catch {
        return [];
      }
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
  shutdowns.push(async () => {
    if (!ended) await h.endSession();
  });
  return h;
}

type Harness = ReturnType<typeof harness>;

let callCounter = 0;

async function callTool(h: Harness, name: string, params: Record<string, unknown>): Promise<ToolResult> {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool.execute(`call_${++callCounter}`, params, new AbortController().signal, undefined, h.ctx);
}

const textOf = (result: ToolResult) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

function agentIdOf(result: ToolResult): string {
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string', 'details.agentId');
  return agentId as string;
}

function renderLines(component: { render(width: number): string[] } | undefined): string[] {
  assert.ok(component, 'renderer returns a component');
  return component.render(200).filter((line) => line.trim() !== '');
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

describe('extension factory', () => {
  it('exports the factory wired to the real process as the default export', () => {
    assert.equal(typeof subagentsExtension, 'function');
    assert.equal(typeof createSubagentsExtension, 'function');
  });

  it('returns at once and registers nothing inside a subagent', async () => {
    const h = harness({ env: { PI_SUBAGENT_DEPTH: '1' } });
    h.load();
    await h.start();
    assert.deepEqual(h.registrations, []);
    assert.deepEqual(h.spawns, []);
  });

  it('registers Agent, SendMessage, TaskStop, and the notification renderer', async () => {
    const h = harness();
    h.load();
    await h.start();
    assert.deepEqual([...h.tools.keys()].sort(), ['Agent', 'SendMessage', 'TaskStop']);
    assert.equal(typeof h.renderers.get(NOTIFICATION_TYPE), 'function');
    assert.ok(h.registrations.includes('on:session_start'));
    assert.ok(h.registrations.includes('on:session_shutdown'));
    assert.deepEqual(h.spawns, [], 'no child before the first Agent call');
  });
});

describe('foreground Agent call', () => {
  it('runs a child end to end and returns its final text', async () => {
    const h = harness({ stubOptions: { finalText: 'Auth lives in src/auth.ts.' } });
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', {
      description: 'Find auth code',
      prompt: 'Where is auth?',
      subagent_type: 'general-purpose',
    });
    assert.notEqual(result.isError, true);
    assert.match(textOf(result), /Auth lives in src\/auth\.ts\./);
    assert.equal(result.details?.status, 'completed');
    assert.deepEqual(h.notifications(), [], 'a foreground run does not notify');
    const prompts = h.received().flatMap((entry) => {
      const received = entry.received as { type?: string; message?: string } | undefined;
      return received?.type === 'prompt' ? [received.message] : [];
    });
    assert.deepEqual(prompts, ['Where is auth?'], 'the task is sent with the prompt command');
    await h.endSession();
    await h.noProcess();
  });

  it('starts the child with the subagent depth and the parent extension flags', async () => {
    const parentArgv = ['--no-extensions', '-e', '/ext/one.ts', '--extension', '/ext/two.ts', 'hello'];
    const callsBefore = piStub.parseArgsCalls.length;
    const h = harness({ argv: parentArgv, activeTools: ['read', 'bash', 'grep', 'find', 'ls', 'Agent'] });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Check flags', prompt: 'p', subagent_type: 'explore' });

    assert.equal(h.spawns.length, 1);
    const [launch] = h.spawns;
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.args[0], STUB, 'the resolved executable arguments come first');
    assert.equal(launch.cwd, import.meta.dirname, 'the child runs in ctx.cwd');
    assert.equal(launch.env.PI_SUBAGENT_DEPTH, '1');
    assert.equal(launch.env.INDEX_TEST_MARKER, 'parent-env', 'the child inherits the parent environment');

    const args = launch.args.slice(1);
    const pairs = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
    assert.deepEqual(pairs('--mode'), ['rpc']);
    assert.deepEqual(pairs('-e'), ['/ext/one.ts', '/ext/two.ts']);
    assert.ok(args.includes('--no-extensions'));
    assert.deepEqual(pairs('--model'), ['stub/parent-model']);
    assert.deepEqual(selectedToolsOf(args), ['read', 'grep', 'find', 'ls']);
    assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    assert.ok(!args.includes('hello'), 'parent messages are not forwarded');
    assert.ok(
      piStub.parseArgsCalls.slice(callsBefore).some((call) => JSON.stringify(call) === JSON.stringify(parentArgv)),
      "the parent's flags are read with pi's parseArgs",
    );
    await h.endSession();
    await h.noProcess();
  });

  it('resolves relative parent -e paths against the parent process cwd, leaving others raw', async () => {
    const parentArgv = [
      '-e',
      './rel.ts',
      '-e',
      'npm:pkg',
      '-e',
      '/abs.ts',
      '-e',
      'builtin:x',
      '-e',
      'git:github.com/a/b',
      '-e',
      'github:a/b',
      '-e',
      'https://example.com/e.ts',
      '-e',
      '~/home.ts',
      '-e',
      'file:./f.ts',
    ];
    const h = harness({ argv: parentArgv });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Check -e', prompt: 'p', subagent_type: 'explore' });

    const [launch] = h.spawns;
    assert.notEqual(launch.cwd, process.cwd(), 'the harness ctx.cwd differs from the parent process cwd');
    const args = launch.args.slice(1);
    const pairs = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
    assert.deepEqual(pairs('-e'), [
      resolve(process.cwd(), 'rel.ts'),
      'npm:pkg',
      '/abs.ts',
      'builtin:x',
      'git:github.com/a/b',
      'github:a/b',
      'https://example.com/e.ts',
      '~/home.ts',
      'file:./f.ts',
    ]);
    await h.endSession();
    await h.noProcess();
  });

  it('forwards the parent isolation flags, including short aliases, but not --offline', async () => {
    const h = harness({ argv: ['--no-mcp', '-ns', '-nc', '--offline'] });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Check isolation', prompt: 'p', subagent_type: 'explore' });

    const args = h.spawns[0].args.slice(1);
    assert.ok(args.includes('--no-mcp'), '--no-mcp is forwarded');
    assert.ok(args.includes('--no-skills'), '-ns is forwarded as --no-skills');
    assert.ok(args.includes('--no-context-files'), '-nc is forwarded as --no-context-files');
    assert.ok(!args.includes('--offline'), '--offline is inherited through PI_OFFLINE, not forwarded');
    await h.endSession();
    await h.noProcess();
  });

  it('adds no isolation flags when the parent had none', async () => {
    // An active MCP tool the child inherits keeps its tool selection from adding --no-mcp on its own.
    // A saved trust decision makes the child load the same MCP configuration, so it may get the tool.
    const h = harness({ argv: [], activeTools: ['read', 'grep', 'mcp__srv__tool'] });
    h.deps.projectTrustFacts = async () => ({ savedDecision: true, approveFlag: false });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Check isolation', prompt: 'p', subagent_type: 'general-purpose' });

    const args = h.spawns[0].args.slice(1);
    for (const flag of ['--no-mcp', '--no-skills', '--no-context-files', '--offline']) {
      assert.ok(!args.includes(flag), `${flag} is not added`);
    }
    await h.endSession();
    await h.noProcess();
  });

  for (const mode of ['print', 'json'] as const) {
    it(`runs in the foreground in ${mode} mode even when asked for the background`, async () => {
      const h = harness({ mode });
      h.load();
      await h.start();
      const result = await callTool(h, 'Agent', {
        description: 'Print mode',
        prompt: 'p',
        subagent_type: 'general-purpose',
        run_in_background: true,
      });
      assert.notEqual(result.isError, true);
      assert.match(textOf(result), /stub final answer/);
      assert.equal(result.details?.status, 'completed');
      await sleep(100);
      assert.deepEqual(h.notifications(), []);
      await h.endSession();
      await h.noProcess();
    });
  }
});

describe('background runs and notification', () => {
  it('notifies exactly once through pi.sendMessage while the session is current', async () => {
    const h = harness({ stubOptions: { finalText: 'Background answer.' } });
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', {
      description: 'Find auth code',
      prompt: 'p',
      subagent_type: 'explore',
      run_in_background: true,
    });
    const agentId = agentIdOf(result);
    assert.equal(result.details?.background, true);

    await waitFor(() => h.notifications().length > 0, 'notification');
    await sleep(200);
    const notifications = h.notifications();
    assert.equal(notifications.length, 1);
    const [{ message, options }] = notifications;
    assert.deepEqual(options, { triggerTurn: true, deliverAs: 'followUp' });
    assert.equal(typeof message.content, 'string');
    const content = message.content as string;
    assert.ok(content.startsWith('<task-notification>'));
    assert.match(content, new RegExp(`<agent_id>${agentId}</agent_id>`));
    assert.match(content, /<status>completed<\/status>/);
    assert.match(content, /Background answer\./);
    assert.equal(message.details?.agentId, agentId);
    assert.equal(message.details?.status, 'completed');

    const renderer = h.renderers.get(NOTIFICATION_TYPE);
    assert.ok(renderer);
    const collapsed = renderLines(renderer(message, { expanded: false, outputPad: 0 }, plainTheme));
    assert.equal(collapsed.length, 1, 'collapsed notification is one line');
    assert.match(collapsed[0], /✓ explore · Find auth code · \d+ turns?/);
    const expanded = renderLines(renderer(message, { expanded: true, outputPad: 0 }, plainTheme)).join('\n');
    assert.match(expanded, /Background answer\./);

    await h.endSession();
    await h.noProcess();
  });

  it('never notifies after session_shutdown, and touches no pi or ctx after it', async () => {
    const h = harness({ stubOptions: { eventDelayMs: 150 } });
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', {
      description: 'Slow work',
      prompt: 'p',
      subagent_type: 'general-purpose',
      run_in_background: true,
    });
    agentIdOf(result);
    await h.endSession();
    h.invalidate();
    await h.noProcess();
    await sleep(800);
    assert.deepEqual(h.notifications(), []);
    assert.deepEqual(h.accessesAfterEnd, []);
  });

  it('never notifies from a generation replaced by a newer session_start', async () => {
    const h = harness({ stubOptions: { eventDelayMs: 150 } });
    h.load();
    await h.start();
    agentIdOf(
      await callTool(h, 'Agent', {
        description: 'Slow work',
        prompt: 'p',
        subagent_type: 'general-purpose',
        run_in_background: true,
      }),
    );
    await h.emit('session_start', { reason: 'new' });
    await sleep(1_000);
    assert.deepEqual(h.notifications(), []);
    await h.endSession();
    await h.noProcess();
  });
});

describe('session_shutdown', () => {
  it('persists interrupted for non-terminal runs and stops every child', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    const ids = [];
    for (const description of ['Hang one', 'Hang two']) {
      ids.push(
        agentIdOf(
          await callTool(h, 'Agent', {
            description,
            prompt: 'wait',
            subagent_type: 'general-purpose',
            run_in_background: true,
          }),
        ),
      );
    }
    const prompted = () => h.received().filter((e) => (e.received as { type?: string } | undefined)?.type === 'prompt');
    await waitFor(() => prompted().length === 2, 'both children prompted');

    await h.endSession();
    h.invalidate();
    await h.noProcess();

    for (const agentId of ids) {
      const records = h.entries.filter((e) => e.customType === SUBAGENT_RUN_ENTRY && e.data.agentId === agentId);
      assert.equal(records.at(-1)?.data.status, 'interrupted', `${agentId} persisted as interrupted`);
    }
    await sleep(300);
    assert.deepEqual(h.notifications(), [], 'interrupted runs do not notify');
    assert.deepEqual(h.accessesAfterEnd, []);
  });

  it('stops a foreground run and returns a result', async () => {
    const h = harness({ scenario: 'hang' });
    h.load();
    await h.start();
    const pending = callTool(h, 'Agent', { description: 'Hang fg', prompt: 'wait', subagent_type: 'general-purpose' });
    await waitFor(() => h.received().some((e) => (e.received as { type?: string } | undefined)?.type === 'prompt'), 'prompt');
    await h.endSession();
    const result = await pending;
    assert.ok(result.content.length > 0, 'the foreground call returns a result');
    assert.notEqual(result.details?.status, 'completed');
    await h.noProcess();
  });

  it('is idempotent and safe before any run', async () => {
    const h = harness();
    h.load();
    await h.start();
    await h.emit('session_shutdown', { reason: 'quit' });
    await h.endSession();
    assert.deepEqual(h.spawns, []);
  });
});

describe('system prompt files of an ephemeral session', () => {
  const SHARED_DIR_NAME = 'pi-subagents';

  /** Points os.tmpdir() at a fresh root where another user pre-created `pi-subagents`. */
  function withSharedTmp(plant: (shared: string, attackerDir: string) => void) {
    const root = mkdtempSync(join(tmpdir(), 'index-test-tmp-'));
    tempDirs.push(root);
    const attackerDir = join(root, 'attacker');
    mkdirSync(attackerDir, { mode: 0o777 });
    chmodSync(attackerDir, 0o777);
    plant(join(root, SHARED_DIR_NAME), attackerDir);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = root;
    return {
      root,
      attackerDir,
      restore: () => {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
      },
    };
  }

  const plants: Array<[string, (shared: string, attackerDir: string) => void]> = [
    ['a symlink to a directory another user controls', (shared, attackerDir) => symlinkSync(attackerDir, shared)],
    [
      'a world-writable directory',
      (shared) => {
        mkdirSync(shared);
        chmodSync(shared, 0o777);
      },
    ],
    ['a regular file', (shared) => writeFileSync(shared, '')],
  ];

  for (const [label, plant] of plants) {
    it(`writes the prompt into a private, fresh directory when <tmpdir>/pi-subagents is ${label}`, async () => {
      const env = withSharedTmp(plant);
      const shared = join(env.root, SHARED_DIR_NAME);
      const sharedBefore = lstatSync(shared);
      const attackerBefore = readdirSync(env.attackerDir);
      let promptDir: string | undefined;
      let promptDirStat: Stats | undefined;
      try {
        const h = harness({
          mode: 'print',
          ephemeral: true,
          onSpawn: (args) => {
            const file = args[args.indexOf('--append-system-prompt') + 1];
            promptDir = dirname(file);
            promptDirStat = lstatSync(promptDir);
          },
        });
        h.load();
        await h.start();
        const result = await callTool(h, 'Agent', {
          description: 'Ephemeral',
          prompt: 'p',
          subagent_type: 'general-purpose',
        });
        assert.notEqual(result.isError, true, textOf(result));
        assert.equal(result.details?.status, 'completed', textOf(result));

        assert.ok(promptDir && promptDirStat, 'the child got an --append-system-prompt file');
        assert.ok(promptDirStat.isDirectory() && !promptDirStat.isSymbolicLink(), 'the prompt directory is a real directory');
        assert.equal(promptDirStat.mode & 0o077, 0, 'only the owner can access the prompt directory');
        assert.equal(promptDirStat.uid, process.getuid?.(), 'the prompt directory belongs to this user');
        const real = realpathSync(promptDir);
        for (const foreign of [realpathSync(env.attackerDir), realpathSync(shared)]) {
          const rel = relative(foreign, real);
          assert.ok(rel.startsWith('..'), `the prompt directory ${real} is outside ${foreign}`);
        }
        assert.deepEqual(readdirSync(env.attackerDir), attackerBefore, 'nothing was written to the foreign directory');
        assert.equal(lstatSync(shared).ino, sharedBefore.ino, 'the pre-existing entry is left alone');

        await h.endSession();
        await h.noProcess();
        const removed = promptDir;
        await waitFor(() => !existsSync(removed), 'the prompt directory to be removed after session teardown');
      } finally {
        env.restore();
      }
    });
  }

  it('gives concurrent ephemeral sessions distinct prompt directories', async () => {
    const env = withSharedTmp(() => {});
    const dirs: string[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        const h = harness({
          mode: 'print',
          ephemeral: true,
          onSpawn: (args) => dirs.push(dirname(args[args.indexOf('--append-system-prompt') + 1])),
        });
        h.load();
        await h.start();
        await callTool(h, 'Agent', {
          description: `Ephemeral ${i}`,
          prompt: 'p',
          subagent_type: 'general-purpose',
        });
      }
      assert.equal(dirs.length, 2);
      assert.notEqual(dirs[0], dirs[1]);
    } finally {
      env.restore();
    }
  });
});
