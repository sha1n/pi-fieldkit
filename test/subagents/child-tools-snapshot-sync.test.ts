import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

// The child's tools are the main session's active tools at the moment it is spawned: they are read
// in the same synchronous step that builds the final argv and spawns, with no promise boundary in
// between. A loadout change that runs in a continuation queued after the trust read resolves, which
// is the launch's last asynchronous step, is reflected in the child's `--tools`.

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
  name: string;
  execute: (id: string, params: unknown, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => Promise<ToolResult>;
}

const TRUST = { savedDecision: true, approveFlag: false };

/** A harness that can change the loadout right after the launch reads it, past the trust read. */
function harness(initialTools: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'child-tools-snapshot-sync-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  let activeTools = [...initialTools];
  /** Runs, in a microtask, after the first read of the active tools once the trust read resolved. */
  let afterNextRead: (() => void) | undefined;
  let armOnTrustResolved: (() => void) | undefined;
  const activeAtSpawn: string[][] = [];

  const { tools, members } = captureRegistrations<{ tool: RegisteredTool }>();
  const spawns: string[][] = [];
  const noop = () => {};
  const { pi, emit } = fakePi({
    events: fakeEvents(),
    ...members,
    registerFlag: noop,
    registerEntryRenderer: noop,
    sendMessage: noop,
    appendEntry: noop,
    getSettings: () => ({}),
    getThinkingLevel: () => 'medium',
    getAllTools: () => [],
    getActiveTools: () => {
      const change = afterNextRead;
      afterNextRead = undefined;
      if (change) queueMicrotask(change);
      return [...activeTools];
    },
    setActiveTools: noop,
  });
  const ctx = {
    cwd,
    mode: 'print',
    hasUI: false,
    ui: { theme: plainTheme, notify: noop, setStatus: noop, setWidget: noop, setTitle: noop, setWorkingMessage: noop },
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => true,
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => join(root, 'main-session.jsonl'),
      getSessionId: () => 'main-session-id',
      getSessionDir: () => root,
      getCwd: () => cwd,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  const spawn: SpawnFunction = (command, args, options) => {
    spawns.push([...args]);
    activeAtSpawn.push([...activeTools]);
    const proc = nodeSpawn(command, args, options);
    spawned.push(proc);
    return proc;
  };
  const deps: SubagentsExtensionDeps = {
    env: { ...process.env, PI_SUBAGENT_DEPTH: undefined, STUB_SCENARIO: 'normal', STUB_OPTIONS: '{}' },
    argv: [],
    piExecutable: { command: process.execPath, args: [STUB] },
    spawn,
    agentDir,
    projectTrustFacts: async () => {
      await Promise.resolve();
      const arm = armOnTrustResolved;
      armOnTrustResolved = undefined;
      arm?.();
      return TRUST;
    },
  };
  shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

  return {
    spawns,
    activeAtSpawn,
    /**
     * Once the next trust read resolves, the first read of the active tools queues `change` as a
     * microtask: it runs after that read and before any continuation the launch awaits next.
     */
    changeAfterSnapshot(change: (current: string[]) => string[]) {
      armOnTrustResolved = () => {
        afterNextRead = () => {
          activeTools = change(activeTools);
        };
      };
    },
    userAgents: join(agentDir, 'agents'),
    async start() {
      createSubagentsExtension(deps)(pi);
      await emit('session_start', { reason: 'startup' }, ctx);
    },
    agent(subagentType: string): Promise<ToolResult> {
      const tool = tools.get('Agent');
      assert.ok(tool, 'Agent is registered');
      return tool.execute(
        'call_1',
        { description: 'Do it', prompt: 'p', subagent_type: subagentType },
        new AbortController().signal,
        undefined,
        ctx,
      );
    },
  };
}

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('\n');

describe('a child gets the main session active tools at the moment of spawn', () => {
  it('omits a tool deactivated in a continuation queued after the active tools are read', async () => {
    const h = harness(['read', 'bash', 'edit']);
    await h.start();
    h.changeAfterSnapshot((current) => current.filter((name) => name !== 'bash'));
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual([...selectedToolsOf(h.spawns[0])].sort(), [...h.activeAtSpawn[0]].sort());
    assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });

  it('applies a definition to the tools active at the moment of spawn', async () => {
    const h = harness(['read', 'bash']);
    mkdirSync(h.userAgents, { recursive: true });
    writeFileSync(
      join(h.userAgents, 'finder.md'),
      '---\nname: finder\ndescription: Finds things.\ntools: read, bash, grep\n---\nYou find things.\n',
    );
    await h.start();
    h.changeAfterSnapshot((current) => current.filter((name) => name !== 'bash'));
    const result = await h.agent('finder');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    const selectable = new Set(['read', 'bash', 'grep']);
    assert.deepEqual([...selectedToolsOf(h.spawns[0])].sort(), h.activeAtSpawn[0].filter((name) => selectable.has(name)).sort());
    assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });
});
