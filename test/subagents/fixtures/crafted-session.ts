import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SubagentsExtensionDeps } from '../../../extensions/subagents/index.ts';
import type { SpawnFunction } from '../../../extensions/subagents/rpc-child.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../../helpers/fake-pi.ts';
import { plainTheme, registerPiStubs } from './pi-stubs.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../../extensions/subagents/index.ts');
const { SUBAGENT_RUN_ENTRY } = await import('../../../extensions/subagents/registry.ts');

const STUB = join(import.meta.dirname, 'stub-child.mjs');

export interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface RegisteredTool {
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<ToolResult>;
}

export interface CraftedPaths {
  root: string;
  /** The parent's working directory, `<root>/project`; created before `craft` runs. */
  cwd: string;
  /** The directory of the main session file. */
  sessionsDir: string;
  /** `<sessionsDir>/<sessionId>/subagents`, the session directory of a main session file named by pi; not created. */
  sessionDir: string;
}

export interface CraftedSessionOptions {
  /** The main session has no session file. */
  ephemeral?: boolean;
  /** What the main session's `getSessionId()` returns; pi restores it from the session file header. */
  sessionId?: string;
  /** The main session directory is a symlink to a directory elsewhere, as pi may be configured with one. */
  linkSessionsDir?: boolean;
  /**
   * The base name of the main session file. By default pi's own naming, `<timestamp>_<sessionId>.jsonl`, when the id is
   * a valid name, otherwise `main-session.jsonl`.
   */
  sessionFileName?: string;
  /** Replaces the extension's dependencies, such as `piExecutable` to start a real pi child. */
  deps?: Partial<SubagentsExtensionDeps>;
  /** The parent's model; `stub/parent-model` by default. */
  model?: { provider: string; id: string };
}

const VALID_NAME = /^[A-Za-z0-9_-]{1,128}$/;

/** Owns the processes and directories of every crafted session; `cleanup` ends them. */
export function craftedSessions() {
  const spawned: ChildProcess[] = [];
  const tempDirs: string[] = [];
  const shutdowns: Array<() => Promise<unknown>> = [];

  async function cleanup(): Promise<void> {
    await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
    for (const child of spawned) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }

  /**
   * A started main session whose file holds the run records `craft` returns; `craft` may also create files.
   * `spawns` holds the arguments of every child spawned, `appended` every entry the extension appended.
   */
  async function sessionWith(
    craft: (paths: CraftedPaths) => Array<Record<string, unknown>>,
    {
      ephemeral = false,
      sessionId = '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
      linkSessionsDir = false,
      sessionFileName,
      deps: depsOverride = {},
      model = { provider: 'stub', id: 'parent-model' },
    }: CraftedSessionOptions = {},
  ) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'crafted-session-')));
    tempDirs.push(root);
    const sessionsDir = join(root, 'home', 'agent', 'sessions');
    const cwd = join(root, 'project');
    if (linkSessionsDir) {
      const realSessionsDir = join(root, 'real-sessions');
      mkdirSync(realSessionsDir);
      mkdirSync(join(root, 'home', 'agent'), { recursive: true });
      symlinkSync(realSessionsDir, sessionsDir, 'dir');
    } else {
      mkdirSync(sessionsDir, { recursive: true });
    }
    mkdirSync(cwd);
    const fileName = sessionFileName ?? (VALID_NAME.test(sessionId) ? `2026-01-01T00-00-00-000Z_${sessionId}.jsonl` : 'main-session.jsonl');
    const mainSessionFile = join(sessionsDir, fileName);
    const sessionDir = join(sessionsDir, sessionId, 'subagents');
    const entries = craft({ root, cwd, sessionsDir, sessionDir }).map((data, i) => ({
      type: 'custom',
      id: `entry-${i}`,
      parentId: null,
      timestamp: new Date(1_700_000_000_000 + i).toISOString(),
      customType: SUBAGENT_RUN_ENTRY,
      data,
    }));

    const { tools, members: registering } = captureRegistrations<{ tool: RegisteredTool }>();
    const spawns: string[][] = [];
    const appended: Array<{ customType: string; data: unknown }> = [];
    const noop = () => {};
    const { pi, emit } = fakePi({
      events: fakeEvents(),
      ...registering,
      registerFlag: noop,
      registerEntryRenderer: noop,
      sendMessage: noop,
      appendEntry: (customType: string, data: unknown) => {
        appended.push({ customType, data });
      },
      getSettings: () => ({}),
      getThinkingLevel: () => 'medium',
      getAllTools: () => [],
      getActiveTools: () => ['read', 'bash', 'Agent', 'SendMessage', 'TaskStop'],
      setActiveTools: noop,
    });
    const ctx = {
      cwd,
      mode: 'tui',
      hasUI: true,
      ui: {
        notify: noop,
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
      model,
      isProjectTrusted: () => true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile: () => (ephemeral ? undefined : mainSessionFile),
        getSessionId: () => sessionId,
        getSessionDir: () => sessionsDir,
        getCwd: () => cwd,
        getEntries: () => entries,
        getBranch: () => entries,
      },
    };
    const spawn: SpawnFunction = (command, args, spawnOptions) => {
      spawns.push([...args]);
      const proc = nodeSpawn(command, args, spawnOptions);
      spawned.push(proc);
      return proc;
    };
    const deps: SubagentsExtensionDeps = {
      env: { ...process.env, PI_SUBAGENT_DEPTH: undefined, STUB_SCENARIO: 'normal', STUB_OPTIONS: '{}' },
      argv: [],
      piExecutable: { command: process.execPath, args: [STUB] },
      spawn,
      ...depsOverride,
    };
    createSubagentsExtension(deps)(pi);
    await emit('session_start', { reason: 'startup' }, ctx);
    shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

    let calls = 0;
    const call = (name: string, params: Record<string, unknown>) => {
      const tool = tools.get(name);
      assert.ok(tool, `the ${name} tool is registered`);
      return tool.execute(`call_${++calls}`, params, new AbortController().signal, undefined, undefined);
    };
    return { root, cwd, sessionsDir, sessionDir, mainSessionFile, spawns, appended, call };
  }

  return { sessionWith, cleanup };
}

/** A completed run record as the extension persists it, with `overrides` applied. */
export function runRecord(agentId: string, sessionFile: string | undefined, overrides: Record<string, unknown> = {}) {
  return {
    agentId,
    type: 'general-purpose',
    description: `Restored ${agentId}`,
    background: false,
    status: 'completed',
    sessionFile,
    model: 'stub/parent-model',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: 0 },
    turns: 1,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...overrides,
  };
}

export const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('\n');
export const flagValues = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
