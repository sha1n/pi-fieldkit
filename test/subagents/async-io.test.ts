import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, it } from 'node:test';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { entriesInSessionDir } from './fixtures/session-dir.ts';
import { captureRegistrations, type EventName, type EventPayload, fakeEvents, fakePi } from '../helpers/fake-pi.ts';
import { sleep, waitFor } from '../helpers/wait.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { SUBAGENT_RUN_ENTRY } = await import('../../extensions/subagents/registry.ts');
const { discoverDefinitions } = await import('../../extensions/subagents/definitions.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const EXTENSION_FRAME = '/extensions/subagents/';

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// --- fs spy -----------------------------------------------------------------------------------
//
// The seam: the extension imports `node:fs` and `node:fs/promises` as builtin ESM modules, whose
// named exports are live bindings that `syncBuiltinESMExports()` refreshes from the CJS objects.
// Wrapping the CJS functions therefore observes every fs call the extension makes, whichever
// import style or API it uses, without adding an fs parameter to the extension's public deps.
// A call is attributed to the extension when its stack has a frame under extensions/subagents/.

interface FsCall {
  api: string;
  path: string | undefined;
  fromExtension: boolean;
}

const PATH_APIS = [
  'access',
  'appendFile',
  'chmod',
  'copyFile',
  'cp',
  'createReadStream',
  'createWriteStream',
  'exists',
  'glob',
  'lstat',
  'mkdir',
  'mkdtemp',
  'open',
  'opendir',
  'readFile',
  'readdir',
  'realpath',
  'rename',
  'rm',
  'rmdir',
  'stat',
  'statfs',
  'unlink',
  'utimes',
  'watch',
  'watchFile',
  'writeFile',
];
const CONTENT_READ_APIS = new Set([
  'readFile',
  'readFileSync',
  'open',
  'openSync',
  'createReadStream',
  'promises.readFile',
  'promises.open',
]);

interface SpyOptions {
  /** Async calls on paths under this directory are delayed, to make discovery observably in flight. */
  delayUnder?: string;
  delayMs?: number;
}

function pathOf(arg: unknown): string | undefined {
  if (typeof arg === 'string') return arg;
  if (arg instanceof URL) return fileURLToPath(arg);
  if (Buffer.isBuffer(arg)) return arg.toString();
  return undefined;
}

function spyFs(options: SpyOptions = {}) {
  const calls: FsCall[] = [];
  const restores: Array<() => void> = [];
  const delayed = (path: string | undefined) => options.delayUnder && path?.startsWith(options.delayUnder);

  function record(api: string, args: unknown[]): string | undefined {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 100;
    const stack = new Error().stack ?? '';
    Error.stackTraceLimit = limit;
    const path = pathOf(args[0]);
    calls.push({ api, path, fromExtension: stack.includes(EXTENSION_FRAME) });
    return path;
  }

  function wrap(target: Record<string, unknown>, name: string, api: string, kind: 'sync' | 'callback' | 'promise'): void {
    const original = target[name];
    if (typeof original !== 'function') return;
    const fn = original as (...args: unknown[]) => unknown;
    let wrapper: (...args: unknown[]) => unknown;
    if (kind === 'promise') {
      wrapper = async function (this: unknown, ...args: unknown[]) {
        const path = record(api, args);
        if (delayed(path)) await sleep(options.delayMs ?? 30);
        return fn.apply(this, args);
      };
    } else if (kind === 'callback') {
      wrapper = function (this: unknown, ...args: unknown[]) {
        const path = record(api, args);
        const callback = args.at(-1);
        if (delayed(path) && typeof callback === 'function') {
          setTimeout(() => fn.apply(this, args), options.delayMs ?? 30);
          return undefined;
        }
        return fn.apply(this, args);
      };
    } else {
      wrapper = function (this: unknown, ...args: unknown[]) {
        record(api, args);
        return fn.apply(this, args);
      };
    }
    for (const key of Reflect.ownKeys(fn)) {
      if (key === 'length' || key === 'name' || key === 'prototype') continue;
      const descriptor = Object.getOwnPropertyDescriptor(fn, key);
      if (descriptor) Object.defineProperty(wrapper, key, descriptor);
    }
    target[name] = wrapper;
    restores.push(() => {
      target[name] = original;
    });
  }

  const fsObject = fs as unknown as Record<string, unknown>;
  for (const name of Object.keys(fsObject)) {
    if (name.endsWith('Sync')) wrap(fsObject, name, name, 'sync');
  }
  for (const name of PATH_APIS) wrap(fsObject, name, name, 'callback');
  const promises = fs.promises as unknown as Record<string, unknown>;
  for (const name of PATH_APIS) wrap(promises, name, `promises.${name}`, 'promise');
  syncBuiltinESMExports();

  return {
    calls,
    /** Sync fs calls the extension made, as `api path` lines. */
    syncFromExtension: () => calls.filter((c) => c.fromExtension && c.api.endsWith('Sync')).map((c) => `${c.api} ${c.path ?? ''}`),
    /** Calls on paths under `dir`, as `api path` lines. */
    under: (dir: string) => calls.filter((c) => c.path?.startsWith(dir)).map((c) => `${c.api} ${c.path}`),
    contentReadsOf: (file: string) => calls.filter((c) => c.path === file && CONTENT_READ_APIS.has(c.api)).map((c) => c.api),
    restore: () => {
      for (const restore of restores.reverse()) restore();
      restores.length = 0;
      syncBuiltinESMExports();
    },
  };
}

type FsSpy = ReturnType<typeof spyFs>;

/** Runs `body` with an fs spy installed, and always removes the spy. */
async function withSpy<T>(options: SpyOptions, body: (spy: FsSpy) => Promise<T>): Promise<T> {
  const spy = spyFs(options);
  try {
    return await body(spy);
  } finally {
    spy.restore();
  }
}

// --- harness ----------------------------------------------------------------------------------

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  details?: { agentId?: string; status?: string };
  isError?: boolean;
}

interface RegisteredTool {
  name: string;
  promptGuidelines?: string[];
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

interface HarnessOptions {
  settings?: unknown;
  /** A session without a session file, as with --no-session. */
  ephemeral?: boolean;
  entries?: unknown[];
  createEphemeralPromptDir?: SubagentsExtensionDeps['createEphemeralPromptDir'];
  removeEphemeralPromptDir?: SubagentsExtensionDeps['removeEphemeralPromptDir'];
}

function harness(options: HarnessOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'async-io-')));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const {
    tools,
    commands,
    members: registering,
  } = captureRegistrations<{ tool: RegisteredTool; command: { handler: (args: string) => Promise<void> } }>();
  const notices: Array<{ message: string; level: string | undefined }> = [];
  const spawns: Array<{ args: string[] }> = [];
  const noop = () => {};

  const {
    pi,
    emit: emitEvent,
    emitPartial: emitPartialEvent,
  } = fakePi({
    events: fakeEvents(),
    ...registering,
    registerFlag: noop,
    registerEntryRenderer: noop,
    sendMessage: noop,
    appendEntry: noop,
    getSettings: () => options.settings ?? {},
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => ['read', 'bash', 'grep', 'Agent', 'SendMessage', 'TaskStop'],
    setActiveTools: noop,
  });

  const sessionFile = options.ephemeral ? undefined : join(root, '2026-01-01T00-00-00-000Z_0198c0de-1a2b-7c3d-8e4f-0123456789ab.jsonl');
  const ctx = {
    cwd,
    mode: 'tui',
    hasUI: true,
    ui: {
      notify(message: string, level?: string) {
        notices.push({ message, level });
      },
      select: () => Promise.resolve(undefined),
      confirm: () => Promise.resolve(false),
      input: () => Promise.resolve(undefined),
      editor: () => Promise.resolve(undefined),
      setStatus: noop,
      setWidget: noop,
      setTitle: noop,
      setWorkingMessage: noop,
      setWorkingIndicator: noop,
      custom: () => Promise.resolve(undefined),
      theme: plainTheme,
    },
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
      getSessionDir: () => root,
      getCwd: () => cwd,
      getEntries: () => entriesInSessionDir(join(root, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents'), options.entries ?? [], cwd),
      getBranch: () => [],
    },
  };

  const spawn: SpawnFunction = (command, args, spawnOptions) => {
    spawns.push({ args: [...args] });
    const proc = nodeSpawn(command, args, spawnOptions);
    spawned.push(proc);
    return proc;
  };

  const deps: SubagentsExtensionDeps = {
    env: { ...process.env, PI_SUBAGENT_DEPTH: undefined, STUB_SCENARIO: 'normal', STUB_OPTIONS: '{}' },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    agentDir,
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
    createEphemeralPromptDir: options.createEphemeralPromptDir,
    removeEphemeralPromptDir: options.removeEphemeralPromptDir,
  };

  const emit = <E extends EventName>(name: E, event: EventPayload<E>) => emitEvent(name, event, ctx);
  const emitPartial = <E extends EventName>(name: E, event: Partial<EventPayload<E>> = {}) => emitPartialEvent(name, event, ctx);

  let ended = false;
  const h = {
    root,
    cwd,
    agentDir,
    projectAgents: join(cwd, '.pi', 'agents'),
    userAgents: join(agentDir, 'agents'),
    /** The prompt directory of a session with a session file. */
    sessionPromptDir: join(root, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents'),
    tools,
    notices,
    spawns,
    emit,
    emitPartial,
    load: () => createSubagentsExtension(deps)(pi),
    start: (reason: EventPayload<'session_start'>['reason'] = 'startup') => emit('session_start', { reason }),
    agents: (args: string) => {
      const handler = commands.get('agents')?.handler;
      assert.ok(handler, 'the agents command is registered');
      return handler(args);
    },
    endSession: async () => {
      if (ended) return;
      ended = true;
      await emit('session_shutdown', { reason: 'quit' });
    },
  };
  shutdowns.push(h.endSession);
  return h;
}

type Harness = ReturnType<typeof harness>;

let callCounter = 0;

function callTool(h: Harness, name: string, params: Record<string, unknown>): Promise<ToolResult> {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool.execute(`call_${++callCounter}`, params, new AbortController().signal, undefined, undefined);
}

const textOf = (result: ToolResult) =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');

const guidance = (h: Harness) => (h.tools.get('Agent')?.promptGuidelines ?? []).join('\n');

const flagValues = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

/** A fixed, whole-second mtime, so a cache keyed on mtime sees exactly the same value after a rewrite. */
const FIXED_MTIME = new Date(1_700_000_000_000);

function writeDefinition(dir: string, file: string, name: string, description: string, mtime?: Date): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, `---\nname: ${name}\ndescription: ${description}\n---\nYou are ${name}.\n`);
  if (mtime) utimesSync(path, mtime, mtime);
  return path;
}

async function listing(h: Harness): Promise<string> {
  const before = h.notices.length;
  await h.agents('list');
  return h.notices
    .slice(before)
    .map((n) => n.message)
    .join('\n');
}

/** Runs one foreground Agent call to completion and waits until its prompt file is removed. */
async function runToCompletion(h: Harness, type: string): Promise<string> {
  const result = await callTool(h, 'Agent', { description: `Run ${type}`, prompt: 'p', subagent_type: type });
  assert.notEqual(result.isError, true, textOf(result));
  const promptFile = flagValues(h.spawns.at(-1)!.args, '--append-system-prompt')[0];
  assert.ok(promptFile, 'the child got a system prompt file');
  await waitFor(() => !existsSync(promptFile), 'the prompt file to be removed');
  return promptFile;
}

// --- 1. disabled does no I/O ------------------------------------------------------------------

describe('a disabled subagents feature', () => {
  it('does no definition discovery I/O at session_start', async () => {
    const h = harness({ settings: { subagents: { enabled: false } } });
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    h.load();
    await withSpy({}, async (spy) => {
      await h.start();
      assert.deepEqual([...spy.under(join(h.cwd, '.pi')), ...spy.under(h.userAgents)], []);
    });
    await h.endSession();
  });

  it('does no definition discovery I/O on /agents reload', async () => {
    const h = harness({ settings: { subagents: { enabled: false } } });
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    h.load();
    await h.start();
    await withSpy({}, async (spy) => {
      await h.agents('reload');
      assert.deepEqual([...spy.under(join(h.cwd, '.pi')), ...spy.under(h.userAgents)], []);
    });
    await h.endSession();
  });
});

// --- 2. no sync fs on the startup and launch path ---------------------------------------------

describe('the startup and launch path', () => {
  it('makes no synchronous fs call at session_start', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    h.load();
    await withSpy({}, async (spy) => {
      await h.start();
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    assert.match(guidance(h), /reviewer: Reviews diffs\./);
    assert.match(guidance(h), /planner: Plans work\./);
    await h.endSession();
  });

  it('makes no synchronous fs call at session_start of an ephemeral session', async () => {
    const h = harness({ ephemeral: true });
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    h.load();
    await withSpy({}, async (spy) => {
      await h.start();
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    await h.endSession();
  });

  it('makes no synchronous fs call on /agents reload', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    h.load();
    await h.start();
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    await withSpy({}, async (spy) => {
      await h.agents('reload');
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    assert.match(guidance(h), /planner: Plans work\./);
    await h.endSession();
  });

  it('makes no synchronous fs call to start a run, write its prompt file, and remove it', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    h.load();
    await h.start();
    await withSpy({}, async (spy) => {
      await runToCompletion(h, 'reviewer');
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    await h.endSession();
  });

  it('makes no synchronous fs call to start a run in an ephemeral session', async () => {
    const h = harness({ ephemeral: true });
    h.load();
    await h.start();
    await withSpy({}, async (spy) => {
      await runToCompletion(h, 'general-purpose');
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    await h.endSession();
  });

  it('makes no synchronous fs call to resume a run with SendMessage', async () => {
    const entry = {
      type: 'custom',
      id: 'entry-1',
      parentId: null,
      timestamp: new Date(1_700_000_000_000).toISOString(),
      customType: SUBAGENT_RUN_ENTRY,
      data: {
        agentId: 'dddddd',
        type: 'general-purpose',
        description: 'Restored dddddd',
        background: true,
        status: 'running',
        sessionFile: '/sessions/dddddd.jsonl',
        model: 'stub/parent-model',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
        turns: 1,
        startedAt: 1_700_000_000_000,
      },
    };
    const h = harness({ entries: [entry] });
    h.load();
    await h.start();
    await withSpy({}, async (spy) => {
      const result = await callTool(h, 'SendMessage', { to: 'dddddd', message: 'carry on' });
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(h.spawns.length, 1);
      const promptFile = flagValues(h.spawns[0].args, '--append-system-prompt')[0];
      await waitFor(() => !existsSync(promptFile), 'the prompt file to be removed');
      assert.deepEqual(spy.syncFromExtension(), []);
    });
    await h.endSession();
  });
});

// --- 3. async discovery with a metadata cache -------------------------------------------------

describe('definition discovery', () => {
  it('is asynchronous', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'async-io-discover-')));
    tempDirs.push(root);
    const result = discoverDefinitions({
      projectRoot: root,
      projectAgentsDir: join(root, 'project'),
      userAgentsDir: join(root, 'user'),
      projectTrusted: true,
    });
    assert.equal(typeof (result as { then?: unknown }).then, 'function', 'discoverDefinitions returns a promise');
    const { definitions } = await result;
    assert.deepEqual(
      definitions.map((d) => d.name),
      ['general-purpose', 'explore'],
    );
  });

  it('reads no file contents again when files are unchanged', async () => {
    const h = harness();
    const file = writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews AAAA.', FIXED_MTIME);
    h.load();
    await h.start();
    assert.match(await listing(h), /Reviews AAAA\./);

    await withSpy({}, async (spy) => {
      await h.start('new');
      assert.deepEqual(spy.contentReadsOf(file), []);
    });
    assert.match(await listing(h), /Reviews AAAA\./);
    await h.endSession();
  });

  it('re-reads a file whose size changed', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.', FIXED_MTIME);
    h.load();
    await h.start();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs and plans.', FIXED_MTIME);
    await h.start('new');
    const listed = await listing(h);
    assert.match(listed, /Reviews diffs and plans\./);
    assert.match(guidance(h), /reviewer: Reviews diffs and plans\./);
    await h.endSession();
  });

  it('re-reads a file whose mtime changed', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews AAAA.', FIXED_MTIME);
    h.load();
    await h.start();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews BBBB.', new Date(1_700_000_100_000));
    await h.start('new');
    assert.match(await listing(h), /Reviews BBBB\./);
    await h.endSession();
  });

  it('picks up an added file and drops a removed one', async () => {
    const h = harness();
    const removed = writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.', FIXED_MTIME);
    h.load();
    await h.start();
    rmSync(removed);
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.', FIXED_MTIME);
    await h.start('new');
    const listed = await listing(h);
    assert.doesNotMatch(listed, /reviewer/);
    assert.match(listed, /planner/);
    const unknown = await callTool(h, 'Agent', { description: 'Review', prompt: 'p', subagent_type: 'reviewer' });
    assert.equal(unknown.isError, true, textOf(unknown));
    await h.endSession();
  });

  it('keeps reporting an unchanged invalid file when served from the cache', async () => {
    const h = harness();
    mkdirSync(h.projectAgents, { recursive: true });
    const bad = join(h.projectAgents, 'broken.md');
    writeFileSync(bad, 'no frontmatter here\n');
    utimesSync(bad, FIXED_MTIME, FIXED_MTIME);
    h.load();
    await h.start();
    const first = h.notices.filter((n) => n.message.includes('broken.md')).length;
    assert.equal(first, 1);
    await h.start('new');
    const warnings = h.notices.filter((n) => n.message.includes('broken.md'));
    assert.equal(warnings.length, 2);
    assert.match(warnings[1].message, /missing YAML frontmatter/);
    await h.endSession();
  });

  it('keeps project over user precedence when served from the cache', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Project reviewer.', FIXED_MTIME);
    writeDefinition(h.userAgents, 'reviewer.md', 'reviewer', 'User reviewer.', FIXED_MTIME);
    h.load();
    await h.start();
    await h.start('new');
    const listed = await listing(h);
    assert.match(listed, /Project reviewer\./);
    assert.doesNotMatch(listed, /User reviewer\./);
    await h.endSession();
  });

  it('re-reads every file on /agents reload, even with unchanged metadata', async () => {
    const h = harness();
    const file = writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews AAAA.', FIXED_MTIME);
    h.load();
    await h.start();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews BBBB.', FIXED_MTIME);
    await withSpy({}, async (spy) => {
      await h.agents('reload');
      assert.notDeepEqual(spy.contentReadsOf(file), []);
    });
    assert.match(await listing(h), /Reviews BBBB\./);
    assert.match(guidance(h), /reviewer: Reviews BBBB\./);
    await h.endSession();
  });

  it('re-reads every file on a session_start for pi /reload, even with unchanged metadata', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews AAAA.', FIXED_MTIME);
    h.load();
    await h.start();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews BBBB.', FIXED_MTIME);
    await h.start('reload');
    assert.match(await listing(h), /Reviews BBBB\./);
    await h.endSession();
  });
});

// --- 4. readiness -----------------------------------------------------------------------------

describe('definition readiness', () => {
  it('has the discovered definitions in the Agent guidance and catalog once session_start resolves', async () => {
    const h = harness();
    writeDefinition(h.projectAgents, 'reviewer.md', 'reviewer', 'Reviews diffs.');
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    h.load();
    await withSpy({ delayUnder: h.root, delayMs: 30 }, async () => {
      await h.start();
    });
    assert.match(guidance(h), /reviewer: Reviews diffs\./);
    assert.match(guidance(h), /planner: Plans work\./);
    const result = await callTool(h, 'Agent', { description: 'Review it', prompt: 'p', subagent_type: 'reviewer' });
    assert.notEqual(result.isError, true, textOf(result));
    await h.endSession();
  });

  it('makes an Agent call during /agents reload wait for the reloaded definitions', async () => {
    const h = harness();
    h.load();
    await h.start();
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    await withSpy({ delayUnder: h.root, delayMs: 50 }, async () => {
      const reloading = h.agents('reload');
      const result = await callTool(h, 'Agent', { description: 'Plan it', prompt: 'p', subagent_type: 'planner' });
      assert.notEqual(result.isError, true, textOf(result));
      await reloading;
    });
    assert.match(guidance(h), /planner: Plans work\./);
    await h.endSession();
  });

  it('reports the reloaded count only after discovery finishes', async () => {
    const h = harness();
    h.load();
    await h.start();
    writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    await withSpy({ delayUnder: h.root, delayMs: 30 }, async () => {
      await h.agents('reload');
    });
    assert.match(h.notices.at(-1)?.message ?? '', /^Reloaded 3 agent definitions\./);
    await h.endSession();
  });
});

// --- 5. lazy prompt directory -----------------------------------------------------------------

describe('the prompt directory', () => {
  /** Points os.tmpdir() at a private directory for the duration of `body`. */
  async function withTmpdir(body: (dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'async-io-tmp-'));
    tempDirs.push(dir);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      await body(dir);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  }

  const promptDirsIn = (dir: string) => readdirSync(dir).filter((name) => name.startsWith('pi-subagents-'));

  it('is not created at session_start of an ephemeral session', async () => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      assert.deepEqual(promptDirsIn(dir), []);
      await h.endSession();
    });
  });

  it('is created privately on the first run of an ephemeral session and removed at shutdown', async () => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptFile = await runToCompletion(h, 'general-purpose');
      const created = promptDirsIn(dir);
      assert.equal(created.length, 1);
      assert.equal(dirname(promptFile), join(dir, created[0]));
      assert.equal(statSync(join(dir, created[0])).mode & 0o777, 0o700);
      await h.endSession();
      await waitFor(() => promptDirsIn(dir).length === 0, 'the prompt directory to be removed after shutdown');
    });
  });

  /** Ends the session and gives the background removal of the prompt directory time to finish. */
  async function endSessionAndSettle(h: Harness): Promise<void> {
    await h.endSession();
    await sleep(300);
  }

  it('is left at shutdown, with a foreign entry in it, while the prompt file of the run is removed', async () => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptFile = await runToCompletion(h, 'general-purpose');
      const promptDir = dirname(promptFile);
      writeFileSync(join(promptDir, 'foreign.txt'), 'foreign');
      await endSessionAndSettle(h);
      assert.equal(readFileSync(join(promptDir, 'foreign.txt'), 'utf8'), 'foreign');
      assert.equal(existsSync(promptFile), false);
      assert.deepEqual(promptDirsIn(dir), [promptDir.slice(dir.length + 1)]);
    });
  });

  it('is left at shutdown when an empty foreign directory replaced it', async () => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptDir = dirname(await runToCompletion(h, 'general-purpose'));
      // Created while the prompt directory still exists, so it cannot reuse its inode.
      const foreign = join(dir, 'foreign');
      mkdirSync(foreign, { mode: 0o700 });
      renameSync(promptDir, join(dir, 'moved'));
      renameSync(foreign, promptDir);
      await endSessionAndSettle(h);
      assert.equal(lstatSync(promptDir).isDirectory(), true);
    });
  });

  it('is left at shutdown when a symbolic link replaced it, and so is what the link leads to', async () => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptDir = dirname(await runToCompletion(h, 'general-purpose'));
      const target = join(dir, 'target');
      mkdirSync(target, { mode: 0o700 });
      writeFileSync(join(target, 'inside.txt'), 'foreign');
      const link = join(dir, 'link');
      symlinkSync(target, link, 'dir');
      renameSync(promptDir, join(dir, 'moved'));
      renameSync(link, promptDir);
      await endSessionAndSettle(h);
      assert.equal(lstatSync(promptDir).isSymbolicLink(), true);
      assert.equal(readFileSync(join(target, 'inside.txt'), 'utf8'), 'foreign');
    });
  });

  const revalidations: Array<[string, (promptDir: string, dir: string) => string]> = [
    [
      'its mode was widened to 0755',
      (promptDir) => {
        fs.chmodSync(promptDir, 0o755);
        return promptDir;
      },
    ],
    [
      'a symbolic link to a private directory replaced it',
      (promptDir, dir) => {
        const target = join(dir, 'target');
        mkdirSync(target, { mode: 0o700 });
        const link = join(dir, 'link');
        symlinkSync(target, link, 'dir');
        renameSync(promptDir, join(dir, 'moved'));
        renameSync(link, promptDir);
        return target;
      },
    ],
    [
      'a different private directory replaced it',
      (promptDir, dir) => {
        // Created while the prompt directory still exists, so it cannot reuse its inode.
        const foreign = join(dir, 'foreign');
        mkdirSync(foreign, { mode: 0o700 });
        renameSync(promptDir, join(dir, 'moved'));
        renameSync(foreign, promptDir);
        return promptDir;
      },
    ],
  ];

  for (const [label, tamper] of revalidations) {
    it(`is checked again before the next prompt file: a run fails without writing one or spawning when ${label}`, {
      skip: process.platform === 'win32' ? 'POSIX owner and mode bits do not apply on Windows' : false,
    }, async () => {
      await withTmpdir(async (dir) => {
        const h = harness({ ephemeral: true });
        h.load();
        await h.start();
        const promptDir = dirname(await runToCompletion(h, 'general-purpose'));
        const watched = tamper(promptDir, dir);
        const spawns = h.spawns.length;

        const result = await callTool(h, 'Agent', { description: 'second run', prompt: 'p', subagent_type: 'general-purpose' });
        const text = textOf(result);
        assert.equal(result.isError, true, text);
        assert.match(text, /the prompt directory is not private/);
        assert.equal(text.includes(dir), false, 'the error names no path');
        assert.equal(h.spawns.length, spawns, 'no child is spawned');
        assert.deepEqual(readdirSync(watched), [], 'no prompt file is written');
        await h.endSession();
      });
    });
  }

  /**
   * From now until the returned restore, every bigint `fs.promises.lstat` of `path` reports a birth time one nanosecond
   * later, as for a different directory created on the same device and inode. Patched through the builtin module seam.
   */
  function laterBirthOf(path: string): () => void {
    const original = fs.promises.lstat;
    fs.promises.lstat = (async (target: fs.PathLike, options?: fs.StatOptions) => {
      const stats = await original(target, options as fs.StatOptions & { bigint: true });
      if (target !== path || typeof stats.ino !== 'bigint') return stats;
      const copy = Object.assign(Object.create(Object.getPrototypeOf(stats)) as fs.BigIntStats, stats);
      copy.birthtimeNs = stats.birthtimeNs + 1n;
      return copy;
    }) as typeof original;
    syncBuiltinESMExports();
    return () => {
      fs.promises.lstat = original;
      syncBuiltinESMExports();
    };
  }

  const reportsBirthTime = (path: string) => fs.lstatSync(path, { bigint: true }).birthtimeNs !== 0n;

  it('is refused for the next prompt file when its birth time differs from the one recorded', async (t) => {
    await withTmpdir(async () => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptDir = dirname(await runToCompletion(h, 'general-purpose'));
      if (!reportsBirthTime(promptDir)) {
        t.skip('this platform reports no birth time');
        await h.endSession();
        return;
      }
      const spawns = h.spawns.length;
      const restore = laterBirthOf(promptDir);
      try {
        const result = await callTool(h, 'Agent', { description: 'second run', prompt: 'p', subagent_type: 'general-purpose' });
        const text = textOf(result);
        assert.equal(result.isError, true, text);
        assert.match(text, /the prompt directory is not private/);
        assert.equal(h.spawns.length, spawns, 'no child is spawned');
        assert.deepEqual(readdirSync(promptDir), [], 'no prompt file is written');
      } finally {
        restore();
      }
      await h.endSession();
    });
  });

  it('is left at shutdown when its birth time differs from the one recorded', async (t) => {
    await withTmpdir(async (dir) => {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      const promptDir = dirname(await runToCompletion(h, 'general-purpose'));
      if (!reportsBirthTime(promptDir)) {
        t.skip('this platform reports no birth time');
        await h.endSession();
        return;
      }
      const restore = laterBirthOf(promptDir);
      try {
        await endSessionAndSettle(h);
      } finally {
        restore();
      }
      assert.deepEqual(promptDirsIn(dir), [promptDir.slice(dir.length + 1)]);
    });
  });

  /** A file system call that waits for the test's release, then does the real work. */
  function heldCall(work: (path: string) => Promise<void>) {
    const calls: string[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const call = async (path: string) => {
      calls.push(path);
      await released;
      await work(path);
    };
    return { calls, call, release };
  }

  /** Issue #29: the contract's stated worst case for a session shutdown. */
  const SHUTDOWN_BOUND_MS = 2_250;

  async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, ms, false)));
    try {
      return await Promise.race([promise.then(() => true), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  it('lets the shutdown hook finish while the creation of the prompt directory is held, and removes it once released', async () => {
    await withTmpdir(async (dir) => {
      const create = heldCall((path) => fs.promises.mkdir(path, { mode: 0o700 }));
      const remove = heldCall((path) => fs.promises.rm(path, { recursive: true, force: true }));
      const h = harness({ ephemeral: true, createEphemeralPromptDir: create.call, removeEphemeralPromptDir: remove.call });
      h.load();
      await h.start();
      const call = callTool(h, 'Agent', { description: 'held', prompt: 'p', subagent_type: 'general-purpose', run_in_background: true });
      await waitFor(() => create.calls.length === 1, 'the prompt directory creation to start');

      const ended = await settlesWithin(h.endSession(), SHUTDOWN_BOUND_MS);
      assert.ok(ended, `the shutdown hook did not finish within ${SHUTDOWN_BOUND_MS} ms`);
      assert.deepEqual(remove.calls, [], 'the removal waits for the creation');
      await call;

      create.release();
      await waitFor(() => remove.calls.length === 1, 'the removal to start once the directory exists');
      assert.equal(promptDirsIn(dir).length, 1, 'the removal is held');
      remove.release();
      await waitFor(() => promptDirsIn(dir).length === 0, 'the prompt directory to be removed');
      assert.deepEqual(h.spawns, [], 'no child spawned after the shutdown');
    });
  });

  it('lets the shutdown hook finish while the removal of the prompt directory is held, and removes it once released', async () => {
    await withTmpdir(async (dir) => {
      const remove = heldCall((path) => fs.promises.rm(path, { recursive: true, force: true }));
      const h = harness({ ephemeral: true, removeEphemeralPromptDir: remove.call });
      h.load();
      await h.start();
      await runToCompletion(h, 'general-purpose');
      assert.equal(promptDirsIn(dir).length, 1);

      const ended = await settlesWithin(h.endSession(), SHUTDOWN_BOUND_MS);
      assert.ok(ended, `the shutdown hook did not finish within ${SHUTDOWN_BOUND_MS} ms`);
      await waitFor(() => remove.calls.length === 1, 'the removal to start');
      assert.equal(promptDirsIn(dir).length, 1, 'the removal is held');
      remove.release();
      await waitFor(() => promptDirsIn(dir).length === 0, 'the prompt directory to be removed');
    });
  });

  it('is not created at session_start of a session with a session file', async () => {
    const h = harness();
    h.load();
    await h.start();
    assert.equal(existsSync(h.sessionPromptDir), false);
    const promptFile = await runToCompletion(h, 'general-purpose');
    assert.equal(dirname(promptFile), h.sessionPromptDir);
    await h.endSession();
  });
});

// --- 6. deferred interleavings ----------------------------------------------------------------

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Replaces `fs.promises[name]` for the extension and the test alike; returns the restore function. */
function interceptPromises(
  name: string,
  wrap: (original: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>,
): () => void {
  const promises = fs.promises as unknown as Record<string, unknown>;
  const original = promises[name] as (...args: unknown[]) => Promise<unknown>;
  promises[name] = wrap(original);
  syncBuiltinESMExports();
  return () => {
    promises[name] = original;
    syncBuiltinESMExports();
  };
}

/** Holds the first `readFile` of `file` until `release()`; later reads pass through. */
function holdFirstRead(file: string) {
  const gate = deferred();
  let reached = false;
  const restore = interceptPromises('open', (original) => async (...args) => {
    if (!reached && pathOf(args[0]) === file) {
      reached = true;
      await gate.promise;
    }
    return original(...args);
  });
  return { reached: () => reached, release: gate.resolve, restore };
}

/** Records the content of every file the extension writes through a promises FileHandle. */
function capturePromptWrites() {
  const written = new Map<string, string>();
  const restore = interceptPromises('open', (original) => async (...args) => {
    const handle = (await original(...args)) as fs.promises.FileHandle;
    const path = pathOf(args[0]);
    if (path?.endsWith('.md')) {
      const writeFile = handle.writeFile.bind(handle);
      handle.writeFile = (async (data: string, ...rest: unknown[]) => {
        written.set(path, String(data));
        return (writeFile as (...a: unknown[]) => Promise<void>)(data, ...rest);
      }) as typeof handle.writeFile;
    }
    return handle;
  });
  return { written, restore };
}

function restoredEntry(agentId: string, type: string) {
  return {
    type: 'custom',
    id: `entry-${agentId}`,
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      agentId,
      type,
      description: `Restored ${agentId}`,
      background: true,
      status: 'completed',
      sessionFile: `/sessions/${agentId}.jsonl`,
      model: 'stub/parent-model',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
      turns: 1,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_000,
    },
  };
}

describe('deferred interleavings', () => {
  it('runs an Agent call that waited through overlapping reloads against the latest one', async () => {
    const h = harness();
    h.load();
    await h.start();
    const planner = writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    const hold = holdFirstRead(planner);
    try {
      const reloadA = h.agents('reload');
      await waitFor(hold.reached, 'reload A to read planner.md');
      const call = callTool(h, 'Agent', { description: 'Code it', prompt: 'p', subagent_type: 'coder' });
      writeDefinition(h.userAgents, 'coder.md', 'coder', 'Writes code.');
      const reloadB = h.agents('reload');
      hold.release();
      const result = await call;
      assert.notEqual(result.isError, true, textOf(result));
      await Promise.all([reloadA, reloadB]);
    } finally {
      hold.restore();
    }
    assert.match(guidance(h), /coder: Writes code\./);
    await h.endSession();
  });

  it('spawns nothing for a SendMessage that waited on a reload when the session is replaced', async () => {
    const h = harness({ entries: [restoredEntry('eeeeee', 'general-purpose')] });
    const planner = writeDefinition(h.userAgents, 'planner.md', 'planner', 'Plans work.');
    h.load();
    await h.start();
    const hold = holdFirstRead(planner);
    try {
      const reloading = h.agents('reload');
      await waitFor(hold.reached, 'the reload to read planner.md');
      const call = callTool(h, 'SendMessage', { to: 'eeeeee', message: 'carry on' }).then(
        (result) => (result.isError ? 'error' : 'ok'),
        () => 'error',
      );
      const replacing = h.start('new');
      hold.release();
      assert.equal(await call, 'error');
      await Promise.all([reloading, replacing]);
    } finally {
      hold.restore();
    }
    await sleep(50);
    assert.equal(h.spawns.length, 0);
    await h.endSession();
  });

  it('resumes with SendMessage using the definition of the latest reload, and fails clearly once the type is gone', async () => {
    const h = harness({ entries: [restoredEntry('ffffff', 'reviewer')] });
    const reviewer = join(h.userAgents, 'reviewer.md');
    mkdirSync(h.userAgents, { recursive: true });
    writeFileSync(reviewer, '---\nname: reviewer\ndescription: Reviews.\n---\nPROMPT-V1\n');
    h.load();
    await h.start();
    const capture = capturePromptWrites();
    try {
      const first = await callTool(h, 'SendMessage', { to: 'ffffff', message: 'first' });
      assert.notEqual(first.isError, true, textOf(first));
      await waitFor(() => capture.written.size === 1, 'the first prompt file');
      assert.match([...capture.written.values()][0], /PROMPT-V1/);
      const firstFile = [...capture.written.keys()][0];
      await waitFor(() => !existsSync(firstFile), 'the first run to close');

      writeFileSync(reviewer, '---\nname: reviewer\ndescription: Reviews.\n---\nPROMPT-V2\n');
      await h.agents('reload');
      const second = await callTool(h, 'SendMessage', { to: 'ffffff', message: 'second' });
      assert.notEqual(second.isError, true, textOf(second));
      await waitFor(() => capture.written.size === 2, 'the second prompt file');
      const secondPrompt = [...capture.written.values()][1];
      assert.match(secondPrompt, /PROMPT-V2/);
      assert.doesNotMatch(secondPrompt, /PROMPT-V1/);
      const secondFile = [...capture.written.keys()][1];
      await waitFor(() => !existsSync(secondFile), 'the second run to close');

      rmSync(reviewer);
      await h.agents('reload');
      const third = await callTool(h, 'SendMessage', { to: 'ffffff', message: 'third' });
      assert.equal(third.isError, true, textOf(third));
      assert.match(textOf(third), /unknown agent type "reviewer"/);
      assert.equal(h.spawns.length, 2);
    } finally {
      capture.restore();
    }
    await h.endSession();
  });

  it("removes the replaced generation's ephemeral prompt directory without a synchronous fs call", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'async-io-tmp-'));
    tempDirs.push(dir);
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    try {
      const h = harness({ ephemeral: true });
      h.load();
      await h.start();
      await runToCompletion(h, 'general-purpose');
      assert.equal(readdirSync(dir).filter((name) => name.startsWith('pi-subagents-')).length, 1);
      await withSpy({}, async (spy) => {
        await h.start('new');
        await waitFor(
          () => readdirSync(dir).filter((name) => name.startsWith('pi-subagents-')).length === 0,
          'the replaced prompt directory to be removed',
        );
        assert.deepEqual(spy.syncFromExtension(), []);
      });
      await h.endSession();
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
    }
  });
});
