import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import { MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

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

/** A fake pi whose main session has exactly `activeTools` active, with empty user and project agent directories. */
function harness(activeTools: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'child-tools-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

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
    projectTrustFacts: () => ({ savedDecision: true, approveFlag: false }),
  };
  shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

  let calls = 0;
  return {
    spawns,
    userAgents: join(agentDir, 'agents'),
    projectAgents: join(cwd, '.pi', 'agents'),
    async start() {
      createSubagentsExtension(deps)(pi);
      await emit('session_start', { reason: 'startup' }, ctx);
    },
    async agent(subagentType: string): Promise<ToolResult> {
      const tool = tools.get('Agent');
      assert.ok(tool, 'Agent is registered');
      return tool.execute(
        `call_${++calls}`,
        { description: 'Do it', prompt: 'p', subagent_type: subagentType },
        new AbortController().signal,
        undefined,
        ctx,
      );
    },
  };
}

function writeDefinition(dir: string, name: string, tools: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: Does ${name} work.\ntools: ${tools}\n---\nYou do ${name} work.\n`,
  );
}

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('\n');

describe('Agent starts a child with no tool the main session lacks', () => {
  for (const source of ['user', 'project'] as const) {
    it(`drops bash from a ${source} definition listing it when the parent has only read`, async () => {
      const h = harness(['read']);
      writeDefinition(source === 'user' ? h.userAgents : h.projectAgents, 'builder', 'read, bash');
      await h.start();
      const result = await h.agent('builder');
      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(h.spawns.length, 1);
      assert.deepEqual(selectedToolsOf(h.spawns[0]), ['read']);
      assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    });
  }

  it('drops the built-in explore tools the parent lacks', async () => {
    const h = harness(['read']);
    await h.start();
    const result = await h.agent('explore');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(selectedToolsOf(h.spawns[0]), ['read']);
    assert.ok(toolEntriesOf(h.spawns[0]).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });

  it('starts the child with --no-tools when the definition lists only tools the parent lacks', async () => {
    const h = harness(['read']);
    writeDefinition(h.userAgents, 'shell', 'bash');
    await h.start();
    const result = await h.agent('shell');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.ok(h.spawns[0].includes('--no-tools'), `--no-tools in ${JSON.stringify(h.spawns[0])}`);
    assert.deepEqual(toolEntriesOf(h.spawns[0]), [], 'no --tools entry, the sentinel included');
  });
});
