import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { entriesInSessionDir, inSessionDir } from './fixtures/session-dir.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { SUBAGENT_RUN_ENTRY } = await import('../../extensions/subagents/registry.ts');

/**
 * The phase-4 dependency added by this contract: pi's agent directory (what `getAgentDir()`
 * returns). User definitions are read from `<agentDir>/agents`.
 */
type Phase4Deps = SubagentsExtensionDeps & { agentDir?: string };

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const STALE = 'This extension ctx is stale after session replacement or reload.';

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

interface DialogCall {
  method: 'select' | 'confirm' | 'input' | 'editor';
  args: unknown[];
  signal: AbortSignal | undefined;
}

/** Answers a parent dialog; the default never settles until its signal aborts. */
type DialogAnswer = (call: DialogCall) => Promise<unknown>;

interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  customType?: string;
  data?: unknown;
}

interface HarnessOptions {
  scenario?: string;
  stubOptions?: Record<string, unknown>;
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  /** What `pi.getSettings()` returns. */
  settings?: unknown;
  projectTrusted?: boolean;
  /** Every entry of the session file, as `sessionManager.getEntries()` returns them. */
  entries?: SessionEntry[];
  /** The active branch, as `sessionManager.getBranch()` returns it. */
  branch?: SessionEntry[];
  answer?: DialogAnswer;
}

/** Returns the answer pi's dialog gives on dismissal once the call's signal aborts. */
function dismissedOnAbort(call: DialogCall): Promise<unknown> {
  const dismissed = call.method === 'confirm' ? false : undefined;
  return new Promise((resolve) => {
    if (!call.signal) return;
    if (call.signal.aborted) resolve(dismissed);
    else call.signal.addEventListener('abort', () => resolve(dismissed), { once: true });
  });
}

/**
 * A fake pi and ctx with a project directory (`cwd`) and an agent directory, both empty
 * temporary directories. After `endSession()` every pi or ctx access is recorded; after
 * `invalidate()` accessors also throw, as pi's do.
 */
function harness(options: HarnessOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'index-session-events-')));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const recordFile = join(root, 'received.jsonl');
  const mode = options.mode ?? 'tui';
  const hasUI = mode === 'tui' || mode === 'rpc';

  const { tools, members: registering } = captureRegistrations<{ tool: RegisteredTool }>();
  const entries: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const spawns: Array<{ args: string[] }> = [];
  const pids: number[] = [];
  const notices: Array<{ message: string; level: string | undefined }> = [];
  const dialogs: DialogCall[] = [];
  const answer = options.answer ?? dismissedOnAbort;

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
    ...registering,
    registerFlag: noop,
    registerEntryRenderer: noop,
    sendMessage: noop,
    appendEntry(customType, data) {
      entries.push({ customType, data: data as Record<string, unknown> });
    },
    getSettings: () => options.settings ?? {},
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'],
    setActiveTools: noop,
  });
  const pi = guard(rawPi, 'pi');

  const dialog =
    (method: DialogCall['method']) =>
    (...args: unknown[]) => {
      const last = args.at(-1);
      const signal = last && typeof last === 'object' && 'signal' in last ? (last as { signal?: AbortSignal }).signal : undefined;
      const call: DialogCall = { method, args, signal };
      dialogs.push(call);
      return answer(call);
    };
  const ui = {
    notify(message: string, level?: string) {
      notices.push({ message, level });
    },
    select: dialog('select'),
    confirm: dialog('confirm'),
    input: dialog('input'),
    editor: dialog('editor'),
    setStatus: noop,
    setWidget: noop,
    setTitle: noop,
    setWorkingMessage: noop,
    setWorkingIndicator: noop,
    custom: () => Promise.resolve(undefined),
    theme: plainTheme,
  };
  const sessionFile = join(root, '2026-01-01T00-00-00-000Z_0198c0de-1a2b-7c3d-8e4f-0123456789ab.jsonl');
  const subagentSessionDir = join(root, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  const restoredEntries = entriesInSessionDir(subagentSessionDir, options.entries ?? [], cwd);
  const ctx = guard(
    {
      cwd,
      mode,
      hasUI,
      ui,
      model: { provider: 'stub', id: 'parent-model' },
      isProjectTrusted: () => options.projectTrusted ?? true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => sessionFile,
        getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
        getSessionDir: () => root,
        getCwd: () => cwd,
        getEntries: () => restoredEntries,
        getBranch: () => options.branch ?? [],
      },
    },
    'ctx',
  );

  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    spawns.push({ args: [...args] });
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    if (proc.pid !== undefined) pids.push(proc.pid);
    return proc;
  };

  const deps: Phase4Deps = {
    env: {
      ...process.env,
      PI_SUBAGENT_DEPTH: undefined,
      STUB_SCENARIO: options.scenario ?? 'normal',
      STUB_OPTIONS: JSON.stringify({
        recordFile,
        ...options.stubOptions,
        sessionFile: inSessionDir(subagentSessionDir, options.stubOptions?.sessionFile, cwd),
      }),
    },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    agentDir,
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  };

  /** Emits an event and returns each handler's result. */
  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  const h = {
    root,
    cwd,
    agentDir,
    sessionFile,
    subagentSessionDir,
    tools,
    entries,
    spawns,
    notices,
    dialogs,
    accessesAfterEnd,
    emit,
    emitPartial,
    load: () => createSubagentsExtension(deps as SubagentsExtensionDeps)(pi),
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
    noProcess: () => waitFor(() => pids.every((pid) => !isAlive(pid)), 'no child process'),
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
  return tool.execute(`call_${++callCounter}`, params, new AbortController().signal, undefined, undefined);
}

const textOf = (result: ToolResult) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

function agentIdOf(result: ToolResult): string {
  const agentId = result.details?.agentId;
  assert.equal(typeof agentId, 'string', `details.agentId of: ${textOf(result)}`);
  return agentId as string;
}

function startBackground(h: Harness, description: string, type = 'general-purpose'): Promise<string> {
  return callTool(h, 'Agent', { description, prompt: 'wait', subagent_type: type, run_in_background: true }).then(agentIdOf);
}

const receivedOfType = (h: Harness, type: string) =>
  h.received().flatMap((entry) => {
    const received = entry.received as { type?: string } | undefined;
    return received?.type === type ? [received as Record<string, unknown>] : [];
  });

const flagValues = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

function writeDefinition(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), content);
}

const projectAgents = (h: Harness) => join(h.cwd, '.pi', 'agents');
const userAgents = (h: Harness) => join(h.agentDir, 'agents');

let entryCounter = 0;

function runEntry(data: Record<string, unknown>): SessionEntry {
  entryCounter++;
  return {
    type: 'custom',
    id: `entry-${entryCounter}`,
    parentId: null,
    timestamp: new Date(1_700_000_000_000 + entryCounter).toISOString(),
    customType: SUBAGENT_RUN_ENTRY,
    data,
  };
}

function runRecord(agentId: string, status: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId,
    type: 'general-purpose',
    description: `Restored ${agentId}`,
    background: true,
    status,
    sessionFile: `/sessions/${agentId}.jsonl`,
    model: 'stub/parent-model',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
    turns: 1,
    startedAt: 1_700_000_000_000,
    endedAt: status === 'running' ? undefined : 1_700_000_001_000,
    ...overrides,
  };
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

describe('agent definitions at session_start', () => {
  it('makes project and user definition files usable as Agent types', async () => {
    const h = harness();
    writeDefinition(
      projectAgents(h),
      'reviewer.md',
      '---\nname: reviewer\ndescription: Reviews diffs.\ntools: read, grep\n---\nYou review code.\n',
    );
    writeDefinition(
      userAgents(h),
      'planner.md',
      '---\nname: planner\ndescription: Plans work.\ntools: read\nmodel: stub/planner-model\n---\nYou plan.\n',
    );
    h.load();
    await h.start();

    const reviewed = await callTool(h, 'Agent', { description: 'Review it', prompt: 'p', subagent_type: 'reviewer' });
    assert.notEqual(reviewed.isError, true, textOf(reviewed));
    const planned = await callTool(h, 'Agent', { description: 'Plan it', prompt: 'p', subagent_type: 'Planner' });
    assert.notEqual(planned.isError, true, textOf(planned));

    assert.equal(h.spawns.length, 2);
    assert.deepEqual(selectedToolsOf(h.spawns[0].args), ['read', 'grep']);
    assert.deepEqual(selectedToolsOf(h.spawns[1].args), ['read']);
    for (const { args } of h.spawns) assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    assert.deepEqual(flagValues(h.spawns[1].args, '--model'), ['stub/planner-model']);
    await h.endSession();
    await h.noProcess();
  });

  it('lists discovered types next to the built-in ones for an unknown type', async () => {
    const h = harness();
    writeDefinition(projectAgents(h), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews diffs.\n---\nBody\n');
    writeDefinition(userAgents(h), 'planner.md', '---\nname: planner\ndescription: Plans work.\n---\nBody\n');
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', { description: 'x', prompt: 'p', subagent_type: 'no-such-agent' });
    assert.equal(result.isError, true);
    for (const name of ['reviewer', 'planner', 'general-purpose', 'explore']) {
      assert.match(textOf(result), new RegExp(name));
    }
    assert.deepEqual(h.spawns, []);
  });

  it('ignores project definitions when the project is not trusted', async () => {
    const h = harness({ projectTrusted: false });
    writeDefinition(projectAgents(h), 'reviewer.md', '---\nname: reviewer\ndescription: Reviews diffs.\n---\nBody\n');
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', { description: 'x', prompt: 'p', subagent_type: 'reviewer' });
    assert.equal(result.isError, true);
    assert.deepEqual(h.spawns, []);
  });

  it('reads the definition files again at every session_start', async () => {
    const h = harness();
    h.load();
    await h.start();
    writeDefinition(userAgents(h), 'late.md', '---\nname: late\ndescription: Added later.\n---\nBody\n');
    await h.emit('session_start', { reason: 'reload' });
    const result = await callTool(h, 'Agent', { description: 'x', prompt: 'p', subagent_type: 'late' });
    assert.notEqual(result.isError, true, textOf(result));
    await h.endSession();
    await h.noProcess();
  });

  it('reports an invalid definition file as a warning and keeps the valid ones', async () => {
    const h = harness();
    writeDefinition(userAgents(h), 'broken.md', '---\ndescription: No name.\n---\nBody\n');
    writeDefinition(userAgents(h), 'planner.md', '---\nname: planner\ndescription: Plans work.\n---\nBody\n');
    h.load();
    await h.start();
    const warnings = h.notices.filter((n) => n.level === 'warning' && n.message.includes('broken.md'));
    assert.equal(warnings.length, 1, 'the invalid file is reported once');
    const result = await callTool(h, 'Agent', { description: 'x', prompt: 'p', subagent_type: 'planner' });
    assert.notEqual(result.isError, true, textOf(result));
    await h.endSession();
    await h.noProcess();
  });
});

describe('settings at session_start', () => {
  it('reports invalid settings as a warning without throwing and uses the defaults', async () => {
    const h = harness({
      scenario: 'hang',
      settings: { subagents: { maxConcurrent: 'lots', bogus: true } },
    });
    h.load();
    await h.start();
    const warnings = h.notices
      .filter((n) => n.level === 'warning')
      .map((n) => n.message)
      .join('\n');
    assert.match(warnings, /subagents\.maxConcurrent/);
    assert.match(warnings, /subagents\.bogus/);

    for (const description of ['One', 'Two']) await startBackground(h, description);
    await waitFor(() => receivedOfType(h, 'prompt').length === 2, 'both children prompted with the default limit');
    await h.endSession();
    await h.noProcess();
  });

  it('survives a non-object subagents setting', async () => {
    const h = harness({ settings: { subagents: 'yes' } });
    h.load();
    await h.start();
    assert.ok(h.notices.some((n) => n.level === 'warning' && /subagents/.test(n.message)));
    assert.equal(h.tools.size, 3);
  });

  it('honours maxConcurrent: further runs wait until a slot is free', async () => {
    const h = harness({ scenario: 'hang', settings: { subagents: { maxConcurrent: 1 } } });
    h.load();
    await h.start();
    const first = await startBackground(h, 'First');
    await startBackground(h, 'Second');
    await waitFor(() => receivedOfType(h, 'prompt').length >= 1, 'the first child prompted');
    await sleep(300);
    assert.equal(h.spawns.length, 1, 'the second run is queued');

    await callTool(h, 'TaskStop', { task_id: first });
    await waitFor(() => h.spawns.length === 2, 'the queued run starts once the slot is free');
    await h.endSession();
    await h.noProcess();
  });
});

describe('restore at session_start', () => {
  it('rebuilds runs from every subagent-run entry of the session, not only the active branch', async () => {
    const entries = [
      runEntry(runRecord('aaaaaa', 'running')),
      runEntry(runRecord('aaaaaa', 'completed')),
      runEntry(runRecord('bbbbbb', 'running')),
      {
        type: 'custom',
        id: 'other',
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: 'other',
        data: { agentId: 'cccccc' },
      },
    ];
    const h = harness({ entries, branch: [] });
    h.load();
    await h.start();

    const completed = await callTool(h, 'TaskStop', { task_id: 'aaaaaa' });
    assert.notEqual(completed.isError, true, textOf(completed));
    assert.match(textOf(completed), /already ended: completed/);

    const interrupted = await callTool(h, 'TaskStop', { task_id: 'bbbbbb' });
    assert.notEqual(interrupted.isError, true, textOf(interrupted));
    assert.match(textOf(interrupted), /already ended: interrupted/, 'a start without a terminal record is interrupted');

    const unknown = await callTool(h, 'TaskStop', { task_id: 'cccccc' });
    assert.equal(unknown.isError, true, 'entries of other types are not runs');
    assert.deepEqual(h.spawns, [], 'restoring starts no child');
  });

  it('resumes an interrupted run on its session file with SendMessage', async () => {
    const h = harness({ entries: [runEntry(runRecord('dddddd', 'running'))] });
    h.load();
    await h.start();
    const result = await callTool(h, 'SendMessage', { to: 'dddddd', message: 'carry on' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), /stub final answer/);
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0].args, '--session'), [join(h.subagentSessionDir, 'dddddd.jsonl')]);
    assert.deepEqual(
      receivedOfType(h, 'prompt').map((p) => p.message),
      ['carry on'],
    );
    await h.endSession();
    await h.noProcess();
  });

  it('resumes a run started with a bare model id on the resolved provider/id', async () => {
    const h = harness({ stubOptions: { sessionFile: '/sessions/bare-model.jsonl' } });
    h.load();
    await h.start();
    const agent = h.tools.get('Agent');
    assert.ok(agent, 'tool Agent is registered');
    const toolCtx = {
      cwd: h.cwd,
      mode: 'tui',
      hasUI: true,
      model: { provider: 'stub', id: 'parent-model' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'other', id: 'child-model' },
          { provider: 'stub', id: 'child-model' },
        ],
        getAll: () => [
          { provider: 'other', id: 'child-model' },
          { provider: 'stub', id: 'child-model' },
        ],
      },
    };
    const started = await agent.execute(
      `call_${++callCounter}`,
      { description: 'Bare model', prompt: 'p', model: 'child-model' },
      new AbortController().signal,
      undefined,
      toolCtx as never,
    );
    assert.notEqual(started.isError, true, textOf(started));
    const agentId = agentIdOf(started);
    assert.deepEqual(flagValues(h.spawns[0].args, '--model'), ['stub/child-model']);
    const stored = h.entries.filter((entry) => entry.data.agentId === agentId).at(-1);
    assert.equal(stored?.data.model, 'stub/child-model');

    const resumed = await callTool(h, 'SendMessage', { to: agentId, message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 2);
    assert.deepEqual(flagValues(h.spawns[1].args, '--model'), ['stub/child-model']);
    await h.endSession();
    await h.noProcess();
  });

  it('launches and resumes a validated model with its provider constraint', async () => {
    const h = harness({ stubOptions: { sessionFile: '/sessions/provider-model.jsonl' } });
    h.load();
    await h.start();
    const agent = h.tools.get('Agent');
    assert.ok(agent, 'tool Agent is registered');
    const toolCtx = {
      cwd: h.cwd,
      mode: 'tui',
      hasUI: true,
      model: { provider: 'stub', id: 'parent-model' },
      modelRegistry: {
        getAvailable: () => [
          { provider: 'p', id: 'x/y' },
          { provider: 'p/x', id: 'z' },
        ],
        getAll: () => [
          { provider: 'p', id: 'x/y' },
          { provider: 'p/x', id: 'z' },
        ],
      },
    };
    const started = await agent.execute(
      `call_${++callCounter}`,
      { description: 'Split model', prompt: 'p', model: 'p/x/y' },
      new AbortController().signal,
      undefined,
      toolCtx as never,
    );
    assert.notEqual(started.isError, true, textOf(started));
    const agentId = agentIdOf(started);
    assert.deepEqual(flagValues(h.spawns[0].args, '--provider'), ['p']);
    assert.deepEqual(flagValues(h.spawns[0].args, '--model'), ['p/x/y']);
    const stored = h.entries.filter((entry) => entry.data.agentId === agentId).at(-1);
    assert.equal(stored?.data.model, 'p/x/y');
    assert.equal(stored?.data.modelProvider, 'p');

    const resumed = await callTool(h, 'SendMessage', { to: agentId, message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 2);
    assert.deepEqual(flagValues(h.spawns[1].args, '--provider'), ['p']);
    assert.deepEqual(flagValues(h.spawns[1].args, '--model'), ['p/x/y']);
    await h.endSession();
    await h.noProcess();
  });

  it('resumes a restored run with its stored provider constraint', async () => {
    const h = harness({ entries: [runEntry(runRecord('ffffff', 'running', { model: 'p/x/y', modelProvider: 'p' }))] });
    h.load();
    await h.start();
    const result = await callTool(h, 'SendMessage', { to: 'ffffff', message: 'carry on' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0].args, '--provider'), ['p']);
    assert.deepEqual(flagValues(h.spawns[0].args, '--model'), ['p/x/y']);
    const stored = h.entries.filter((entry) => entry.data.agentId === 'ffffff').at(-1);
    assert.equal(stored?.data.modelProvider, 'p', 'the provider survives the next record');
    await h.endSession();
    await h.noProcess();
  });

  it('resumes a restored run recorded without a provider with --model only', async () => {
    const h = harness({ entries: [runEntry(runRecord('gggggg', 'running', { model: 'stub/child-model' }))] });
    h.load();
    await h.start();
    const result = await callTool(h, 'SendMessage', { to: 'gggggg', message: 'carry on' });
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.equal(h.spawns[0].args.includes('--provider'), false);
    assert.deepEqual(flagValues(h.spawns[0].args, '--model'), ['stub/child-model']);
    await h.endSession();
    await h.noProcess();
  });

  it('restores the new session’s runs after a session replacement', async () => {
    const h = harness({ entries: [runEntry(runRecord('eeeeee', 'completed'))] });
    h.load();
    await h.emit('session_start', { reason: 'resume' });
    const result = await callTool(h, 'TaskStop', { task_id: 'eeeeee' });
    assert.match(textOf(result), /already ended: completed/);
  });
});

describe('dialogs from subagents', () => {
  it('shows each dialog in the parent UI with a "[type · description]" title and returns the answer', async () => {
    const answers: Record<string, unknown> = { select: 'Block', confirm: true, input: 'Bob', editor: 'edited text' };
    const h = harness({
      scenario: 'dialog',
      stubOptions: { dialogs: ['select', 'confirm', 'input', 'editor'] },
      answer: async (call) => answers[call.method],
    });
    h.load();
    await h.start();
    const result = await callTool(h, 'Agent', { description: 'Ask things', prompt: 'p', subagent_type: 'explore' });
    assert.notEqual(result.isError, true, textOf(result));

    assert.deepEqual(
      h.dialogs.map((d) => [d.method, d.args[0]]),
      [
        ['select', '[explore · Ask things] Pick one'],
        ['confirm', '[explore · Ask things] Proceed?'],
        ['input', '[explore · Ask things] Name'],
        ['editor', '[explore · Ask things] Edit'],
      ],
    );
    assert.deepEqual(h.dialogs[0].args[1], ['Allow', 'Block'], 'select options are forwarded');
    assert.equal(h.dialogs[1].args[1], 'Are you sure?', 'the confirm message is forwarded');
    assert.equal(h.dialogs[2].args[1], 'type here', 'the input placeholder is forwarded');
    assert.equal(h.dialogs[3].args[1], 'line 1\nline 2', 'the editor prefill is forwarded');

    const responses = receivedOfType(h, 'extension_ui_response').map(({ type: _type, ...rest }) => rest);
    assert.deepEqual(responses, [
      { id: 'ui-1', value: 'Block' },
      { id: 'ui-2', confirmed: true },
      { id: 'ui-3', value: 'Bob' },
      { id: 'ui-4', value: 'edited text' },
    ]);
    await h.endSession();
    await h.noProcess();
  });

  it('answers cancelled when the user dismisses a value dialog', async () => {
    const h = harness({
      scenario: 'dialog',
      stubOptions: { dialogs: ['select', 'confirm'] },
      answer: async (call) => (call.method === 'confirm' ? false : undefined),
    });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Ask', prompt: 'p', subagent_type: 'general-purpose' });
    const responses = receivedOfType(h, 'extension_ui_response').map(({ type: _type, ...rest }) => rest);
    assert.deepEqual(responses, [
      { id: 'ui-1', cancelled: true },
      { id: 'ui-2', confirmed: false },
    ]);
    await h.endSession();
    await h.noProcess();
  });

  for (const mode of ['print', 'json'] as const) {
    it(`answers cancelled without asking when there is no UI (${mode} mode)`, async () => {
      const h = harness({
        mode,
        scenario: 'dialog',
        stubOptions: { dialogs: ['select', 'confirm', 'input', 'editor'] },
        answer: async () => 'should not be asked',
      });
      h.load();
      await h.start();
      const result = await callTool(h, 'Agent', { description: 'Ask', prompt: 'p', subagent_type: 'general-purpose' });
      assert.notEqual(result.isError, true, textOf(result));
      assert.deepEqual(h.dialogs, []);
      const responses = receivedOfType(h, 'extension_ui_response').map(({ type: _type, ...rest }) => rest);
      assert.deepEqual(responses, [
        { id: 'ui-1', cancelled: true },
        { id: 'ui-2', cancelled: true },
        { id: 'ui-3', cancelled: true },
        { id: 'ui-4', cancelled: true },
      ]);
      await h.endSession();
      await h.noProcess();
    });
  }

  it('dismisses an open dialog at session_shutdown and touches no UI afterwards', async () => {
    const h = harness({ scenario: 'dialog', stubOptions: { dialogs: ['confirm', 'select'] } });
    h.load();
    await h.start();
    await startBackground(h, 'Gate');
    await waitFor(() => h.dialogs.length === 1, 'the dialog is shown');
    const [open] = h.dialogs;
    assert.ok(open.signal, 'the dialog is opened with an abort signal');
    assert.equal(open.signal.aborted, false);

    await h.endSession();
    h.invalidate();
    assert.equal(open.signal.aborted, true, 'the dialog is dismissed when the session ends');
    await h.noProcess();
    await sleep(200);
    assert.equal(h.dialogs.length, 1, 'no dialog after shutdown');
    assert.deepEqual(h.accessesAfterEnd, []);
  });
});

describe('session_before_switch and session_before_fork', () => {
  const cases = [
    ['session_before_switch', { reason: 'new' }],
    ['session_before_fork', { entryId: 'entry-1', position: 'at' }],
  ] as const;

  for (const [event, payload] of cases) {
    describe(event, () => {
      it('asks to confirm when runs are active, and cancels when declined', async () => {
        const h = harness({ scenario: 'hang', answer: async () => false });
        h.load();
        await h.start();
        await startBackground(h, 'One');
        await startBackground(h, 'Two');

        const results = await h.emit(event, payload);
        assert.equal(h.dialogs.length, 1);
        const [ask] = h.dialogs;
        assert.equal(ask.method, 'confirm');
        assert.match(ask.args.slice(0, 2).join('\n'), /2 subagents are running and will be stopped/);
        assert.ok(
          results.some((r) => (r as { cancel?: boolean } | undefined)?.cancel === true),
          'cancelled',
        );

        await sleep(100);
        assert.equal(receivedOfType(h, 'abort').length, 0, 'declining does not stop the runs');
        await h.endSession();
        await h.noProcess();
      });

      it('proceeds when the user confirms', async () => {
        const h = harness({ scenario: 'hang', answer: async () => true });
        h.load();
        await h.start();
        await startBackground(h, 'One');
        const results = await h.emit(event, payload);
        assert.equal(h.dialogs.length, 1);
        assert.ok(
          results.every((r) => (r as { cancel?: boolean } | undefined)?.cancel !== true),
          'not cancelled',
        );
        await h.endSession();
        await h.noProcess();
      });

      it('proceeds without asking when no run is active', async () => {
        const h = harness({ answer: async () => false });
        h.load();
        await h.start();
        await callTool(h, 'Agent', { description: 'Done', prompt: 'p', subagent_type: 'general-purpose' });
        const results = await h.emit(event, payload);
        assert.deepEqual(h.dialogs, []);
        assert.ok(results.every((r) => (r as { cancel?: boolean } | undefined)?.cancel !== true));
        await h.endSession();
        await h.noProcess();
      });

      it('proceeds without asking when there is no UI', async () => {
        const h = harness({ scenario: 'hang', mode: 'print', answer: async () => false });
        h.load();
        await h.start();
        const pending = callTool(h, 'Agent', { description: 'Hang', prompt: 'wait', subagent_type: 'general-purpose' });
        await waitFor(() => receivedOfType(h, 'prompt').length === 1, 'the child prompted');
        const results = await h.emit(event, payload);
        assert.deepEqual(h.dialogs, []);
        assert.ok(results.every((r) => (r as { cancel?: boolean } | undefined)?.cancel !== true));
        await h.endSession();
        await pending;
        await h.noProcess();
      });
    });
  }
});

describe('untrusted text from subagents in parent dialogs and notices', () => {
  const OSC52 = '\x1b]52;c;SGVsbG8=\x07';
  const CLEAR = '\x1b[2J';
  const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
  const CONTROL_EXCEPT_NEWLINE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

  async function dialogRun(fields: Record<string, Record<string, unknown>>, answer: DialogAnswer) {
    const h = harness({ scenario: 'dialog', stubOptions: { dialogs: Object.keys(fields), dialogFields: fields }, answer });
    h.load();
    await h.start();
    await callTool(h, 'Agent', { description: 'Ask', prompt: 'p', subagent_type: 'explore' });
    return h;
  }

  it('shows the child dialog title on one line without control characters', async () => {
    const h = await dialogRun({ input: { title: `Name${OSC52}\r\nFAKE${CLEAR}` } }, async () => 'x');
    const title = h.dialogs[0]!.args[0] as string;
    assert.doesNotMatch(title, CONTROL, JSON.stringify(title));
    assert.match(title, /^\[explore · Ask\] Name.* FAKE/);
    await h.endSession();
    await h.noProcess();
  });

  it('shows sanitized select labels and returns the original option value', async () => {
    const original = `Al${CLEAR}low\nnow`;
    const h = await dialogRun({ select: { title: 'Pick', options: [original, 'Block'] } }, async (call) => (call.args[1] as string[])[0]);
    const labels = h.dialogs[0]!.args[1] as string[];
    for (const label of labels) assert.doesNotMatch(label, CONTROL, JSON.stringify(label));
    const responses = receivedOfType(h, 'extension_ui_response').map(({ type: _type, ...rest }) => rest);
    assert.deepEqual(responses, [{ id: 'ui-1', value: original }]);
    await h.endSession();
    await h.noProcess();
  });

  /** Shows each select row distinctly and returns what the child gets when the user picks row `pick`. */
  async function selectRow(options: string[], pick: number) {
    const h = await dialogRun({ select: { title: 'Pick', options } }, async (call) => (call.args[1] as string[])[pick]);
    const labels = h.dialogs[0]!.args[1] as string[];
    const responses = receivedOfType(h, 'extension_ui_response').map(({ type: _type, ...rest }) => rest);
    await h.endSession();
    await h.noProcess();
    return { labels, responses };
  }

  const assertSelectableLabels = (labels: string[], count: number) => {
    assert.equal(labels.length, count, JSON.stringify(labels));
    assert.equal(new Set(labels).size, labels.length, `labels are distinct: ${JSON.stringify(labels)}`);
    for (const label of labels) {
      assert.notEqual(label.trim(), '', `labels are nonempty: ${JSON.stringify(labels)}`);
      assert.doesNotMatch(label, CONTROL, JSON.stringify(label));
    }
  };

  for (const [name, options] of [
    ['control characters', ['a', 'a\x1b\x07']],
    ['a newline', ['x y', 'x\ny']],
  ] as const) {
    it(`returns the chosen row's original when select labels collide after removing ${name}`, async () => {
      const { labels, responses } = await selectRow([...options], 1);
      assertSelectableLabels(labels, 2);
      assert.deepEqual(responses, [{ id: 'ui-1', value: options[1] }]);
    });
  }

  it('shows a select option that sanitizes to nothing as a visible label and returns its original', async () => {
    const empty = '\x1b\x07\r\n';
    const { labels, responses } = await selectRow(['Allow', empty], 1);
    assertSelectableLabels(labels, 2);
    assert.deepEqual(responses, [{ id: 'ui-1', value: empty }]);
  });

  it('strips control characters from the confirm body but keeps its line breaks', async () => {
    const h = await dialogRun({ confirm: { title: 'Proceed?', message: `line 1${OSC52}\nline 2${CLEAR}\r` } }, async () => true);
    const body = h.dialogs[0]!.args[1] as string;
    assert.doesNotMatch(body, CONTROL_EXCEPT_NEWLINE, JSON.stringify(body));
    assert.equal(body.split('\n').length, 2, JSON.stringify(body));
    assert.match(body, /^line 1.*\nline 2/);
    await h.endSession();
    await h.noProcess();
  });

  it('shows the input placeholder on one line without control characters', async () => {
    const h = await dialogRun(
      { input: { title: 'Name', placeholder: `type${OSC52}\r\nhere${CLEAR}\x1b]8;;http://x\x07` } },
      async () => 'x',
    );
    const placeholder = h.dialogs[0]!.args[1] as string;
    assert.doesNotMatch(placeholder, CONTROL, JSON.stringify(placeholder));
    assert.match(placeholder, /^type.* here/);
    await h.endSession();
    await h.noProcess();
  });

  it('strips control characters from the editor prefill but keeps its line breaks', async () => {
    const h = await dialogRun(
      { editor: { title: 'Edit', prefill: `line 1${OSC52}\nline 2\x1b[31m red\r\nline 3${CLEAR}` } },
      async () => 'x',
    );
    const prefill = h.dialogs[0]!.args[1] as string;
    assert.doesNotMatch(prefill, CONTROL_EXCEPT_NEWLINE, JSON.stringify(prefill));
    assert.equal(prefill.split('\n').length, 3, JSON.stringify(prefill));
    assert.match(prefill, /^line 1.*\nline 2.* red\nline 3/);
    await h.endSession();
    await h.noProcess();
  });

  it('keeps tabs in the editor prefill and normalizes its line endings as pi does', async () => {
    const h = await dialogRun({ editor: { title: 'Edit', prefill: `if x:\r\n\treturn 1\x1b[2J\rdone` } }, async () => 'x');
    assert.equal(h.dialogs[0]!.args[1], 'if x:\n\treturn 1[2J\ndone');
    await h.endSession();
    await h.noProcess();
  });

  it('reports an unknown setting key on one line without control characters', async () => {
    const h = harness({ settings: { subagents: { [`bo${CLEAR}gus\nFAKE`]: true } } });
    h.load();
    await h.start();
    const warnings = h.notices.filter((n) => n.level === 'warning' && n.message.includes('Unknown setting'));
    assert.equal(warnings.length, 1, JSON.stringify(h.notices));
    assert.doesNotMatch(warnings[0]!.message, CONTROL, JSON.stringify(warnings[0]!.message));
  });
});
