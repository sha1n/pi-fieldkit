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

// The child's tools are the main session's active tools when the child is spawned: read in the
// spawn-time argument callback after its trust read, not when the `Agent` call is queued. A tool
// deactivated while the launch is pending is not passed; one activated meanwhile is eligible.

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

/** A harness whose trust read can be held open, as the launch's last asynchronous step before spawn. */
function harness(initialTools: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'child-tools-snapshot-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  let activeTools = [...initialTools];
  let hold: { reached: () => void; release: Promise<void> } | undefined;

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
    getActiveTools: () => [...activeTools],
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
      const current = hold;
      hold = undefined;
      if (current) {
        current.reached();
        await current.release;
      }
      return TRUST;
    },
  };
  shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

  return {
    spawns,
    userAgents: join(agentDir, 'agents'),
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
    /** Holds the next trust read open; resolves `reached` when it starts. */
    holdNextTrustRead() {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      hold = { reached, release: new Promise<void>((resolve) => (release = resolve)) };
      return { reached: reachedPromise, release: () => release() };
    },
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

describe('a child gets the main session active tools at spawn', () => {
  it('omits a tool deactivated and passes one activated while the launch waits on its trust read', async () => {
    const h = harness(['read', 'bash', 'edit']);
    await h.start();
    const held = h.holdNextTrustRead();
    const pending = h.agent('general-purpose');
    await held.reached;
    h.setActiveTools(['read', 'edit', 'grep']);
    held.release();
    const result = await pending;
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual([...selectedToolsOf(h.spawns[0])].sort(), ['edit', 'grep', 'read']);
    assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });

  it('applies a definition to the tools active at spawn', async () => {
    const h = harness(['read', 'bash']);
    mkdirSync(h.userAgents, { recursive: true });
    writeFileSync(
      join(h.userAgents, 'finder.md'),
      '---\nname: finder\ndescription: Finds things.\ntools: read, bash, grep\n---\nYou find things.\n',
    );
    await h.start();
    const held = h.holdNextTrustRead();
    const pending = h.agent('finder');
    await held.reached;
    h.setActiveTools(['read', 'grep']);
    held.release();
    const result = await pending;
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual([...selectedToolsOf(h.spawns[0])].sort(), ['grep', 'read']);
    assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });
});
