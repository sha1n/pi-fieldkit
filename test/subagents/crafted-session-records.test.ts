import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { existingSessionFile } from './fixtures/existing-file.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');
const { SUBAGENT_RUN_ENTRY } = await import('../../extensions/subagents/registry.ts');

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const shutdowns: Array<() => Promise<unknown>> = [];

after(async () => {
  await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface ToolResult {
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

/**
 * A started session whose file holds the run records `craft` returns. The session file lies three
 * directories below the temporary root, so a path that climbs out of the prompt directory stays inside it.
 */
async function sessionWith(
  craft: (paths: { sessionDir: string; cwd: string }) => Array<Record<string, unknown>>,
  { ephemeral = false } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crafted-session-records-')));
  tempDirs.push(root);
  const sessionsDir = join(root, 'home', 'agent', 'sessions');
  const cwd = join(root, 'project');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(cwd);
  const mainSessionFile = join(sessionsDir, '2026-01-01T00-00-00-000Z_0198c0de-1a2b-7c3d-8e4f-0123456789ab.jsonl');
  const sessionDir = join(sessionsDir, '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  const entries = craft({ sessionDir, cwd }).map((data, i) => ({
    type: 'custom',
    id: `entry-${i}`,
    parentId: null,
    timestamp: new Date(1_700_000_000_000 + i).toISOString(),
    customType: SUBAGENT_RUN_ENTRY,
    data,
  }));

  const { tools, members: registering } = captureRegistrations<{ tool: RegisteredTool }>();
  const spawns: string[][] = [];
  const noop = () => {};
  const { pi, emit } = fakePi({
    events: fakeEvents(),
    ...registering,
    registerFlag: noop,
    registerEntryRenderer: noop,
    sendMessage: noop,
    appendEntry: noop,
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
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => (ephemeral ? undefined : mainSessionFile),
      getSessionId: () => '0198c0de-1a2b-7c3d-8e4f-0123456789ab',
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
  return { root, sessionDir, spawns, call };
}

function record(agentId: string, sessionFile: string | undefined, overrides: Record<string, unknown> = {}) {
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

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('\n');
const flagValues = (args: string[], flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
}

describe('a session file with a crafted subagent run record', () => {
  it("resumes a genuine record on its session file, with its prompt file in the session's subagent directory", async () => {
    const h = await sessionWith(({ sessionDir, cwd }) => [record('abc123', existingSessionFile(join(sessionDir, 'child.jsonl'), cwd))]);
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
    assert.deepEqual(flagValues(h.spawns[0]!, '--append-system-prompt').map(dirname), [h.sessionDir]);
  });

  it('does not restore a record whose agent id is a path, so no prompt file is written outside the prompt directory', async () => {
    const hostile = '../../../x';
    const h = await sessionWith(({ sessionDir }) => [record(hostile, join(sessionDir, 'child.jsonl'))]);
    const resumed = await h.call('SendMessage', { to: hostile, message: 'more' });
    assert.equal(resumed.isError, true, textOf(resumed));
    assert.match(textOf(resumed), /Unknown agent id/);
    assert.deepEqual(h.spawns, []);
    assert.deepEqual(filesUnder(h.root), []);
  });

  it('lists a record whose session file is /etc/passwd, and does not resume it', async () => {
    const h = await sessionWith(() => [record('abc123', '/etc/passwd')]);
    const listed = await h.call('TaskStop', { task_id: 'abc123' });
    assert.notEqual(listed.isError, true, textOf(listed));
    assert.match(textOf(listed), /already ended: completed/);

    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.equal(resumed.isError, true, textOf(resumed));
    assert.match(textOf(resumed), /no session to resume/);
    assert.deepEqual(h.spawns, []);
  });

  it('does not pass a crafted model or provider to the child it resumes', async () => {
    const h = await sessionWith(({ sessionDir, cwd }) => [
      record('abc123', existingSessionFile(join(sessionDir, 'child.jsonl'), cwd), { model: '--no-session', modelProvider: '--approve' }),
    ]);
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--provider'), []);
    assert.deepEqual(flagValues(h.spawns[0]!, '--model'), ['stub/parent-model']);
  });

  it('keeps no session file of a record when the main session is not persisted', async () => {
    const h = await sessionWith(({ sessionDir }) => [record('abc123', join(sessionDir, 'child.jsonl'))], { ephemeral: true });
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.equal(resumed.isError, true, textOf(resumed));
    assert.match(textOf(resumed), /no session to resume/);
    assert.deepEqual(h.spawns, []);
  });
});
