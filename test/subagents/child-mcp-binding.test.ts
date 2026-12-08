import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ToolExposure, ToolInfo } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import * as invocation from '../../extensions/subagents/invocation.ts';
import type { ParentState } from '../../extensions/subagents/invocation.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { excludedOf, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

// pi names an MCP tool by server name, and a project `.pi/mcp.json` entry replaces the user-level server
// of the same name; pi reads the project file only in a trusted session (`docs/mcp.md`, "Configure
// servers"). The parent's servers were loaded with `ctx.isProjectTrusted()`; the child reads the project
// file only under `--approve`. When those differ, a name such as `mcp__a__search` can bind to a different
// server definition under the same server name in the child, and pi offers no way to verify before spawn
// which server a name will select there, so the child gets no MCP tool.
//
// The MCP resource tools resolve every enabled server with resources in the child, including a server
// the parent could not call at spawn, and pi offers no per-server scope for them, so a child never gets
// one. A child whose final tool set has no MCP-classified tool gets `--no-mcp`, so pi starts no server.

const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
const isMcpClassified = (name: string) => name.startsWith('mcp__') || RESOURCE_TOOLS.includes(name);

function toolInfo(name: string, exposure: ToolExposure, reaches = false): ToolInfo {
  return {
    name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    exposure,
    sourceInfo: { path: '<builtin:mcp>', source: 'builtin', scope: 'user', origin: 'top-level' },
    ...(reaches ? { reachesTools: () => 'all' as const } : {}),
  };
}

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: 'reviewer',
    description: 'Reviews code',
    systemPrompt: 'You are a code reviewer.',
    background: false,
    source: 'user',
    filePath: '/home/u/.pi/agent/agents/reviewer.md',
    ...overrides,
  };
}

interface Launch {
  active: string[];
  indirect: string[];
  reaching?: string[];
  /** `ctx.isProjectTrusted()` in the parent: the trust state its MCP servers were loaded with. */
  projectTrusted: boolean;
  /** The child gets `--approve` only when true. */
  projectTrustDecided: boolean;
}

function childArgs(def: AgentDefinition, launch: Launch): string[] {
  const parent: ParentState & { projectTrusted?: boolean } = {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools: launch.active,
    indirectTools: launch.indirect,
    reachingTools: launch.reaching ?? ['codemode'],
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrusted: launch.projectTrusted,
    projectTrustDecided: launch.projectTrustDecided,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
  return invocation.buildChildInvocation({ definition: def, description: 'Review the diff', parent, systemPromptFile: '/tmp/prompt.md' })
    .args;
}

/** Trusted parent (pi default, session-only choice, or a decision revoked since start) and a `--no-approve` child. */
const MISMATCH = { projectTrusted: true, projectTrustDecided: false };

function assertNoMcp(args: string[]): void {
  assert.ok(args.includes('--no-approve'), `args: ${JSON.stringify(args)}`);
  assert.deepEqual(selectedToolsOf(args).filter(isMcpClassified), [], `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
  assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  assert.ok(excludedOf(args).includes('mcp__*'), `--exclude-tools: ${JSON.stringify(excludedOf(args))}`);
}

describe('buildChildInvocation fails closed when the child may bind MCP servers differently', () => {
  it('[denied] passes no codemode-only MCP tool from a trusted parent to a --no-approve child', () => {
    assertNoMcp(childArgs(definition(), { active: ['read', 'codemode'], indirect: ['mcp__a__search'], ...MISMATCH }));
  });

  it('[denied] passes no active MCP tool from a trusted parent to a --no-approve child', () => {
    assertNoMcp(childArgs(definition(), { active: ['read', 'mcp__a__search'], indirect: [], ...MISMATCH }));
  });

  it('[denied] passes no MCP resource tool from a trusted parent to a --no-approve child', () => {
    assertNoMcp(
      childArgs(definition(), { active: ['read', 'codemode'], indirect: ['list_mcp_resources', 'read_mcp_resource'], ...MISMATCH }),
    );
  });

  it('[allowed] keeps non-MCP indirect tools on a trust mismatch', () => {
    const args = childArgs(definition(), { active: ['read', 'codemode'], indirect: ['ext_lookup', 'mcp__a__search'], ...MISMATCH });
    assert.ok(selectedToolsOf(args).includes('ext_lookup'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
  });

  it('[allowed] passes the MCP tool when parent and child both load the project config', () => {
    const args = childArgs(definition(), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__search'],
      projectTrusted: true,
      projectTrustDecided: true,
    });
    assert.ok(args.includes('--approve'));
    assert.ok(selectedToolsOf(args).includes('mcp__a__search'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!args.includes('--no-mcp'));
  });

  it('[allowed] passes the MCP tool when neither parent nor child loads the project config', () => {
    const args = childArgs(definition(), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__search'],
      projectTrusted: false,
      projectTrustDecided: false,
    });
    assert.ok(selectedToolsOf(args).includes('mcp__a__search'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!args.includes('--no-mcp'));
  });
});

const MATCHED = { projectTrusted: true, projectTrustDecided: true };

function assertNoResourceTool(args: string[]): void {
  assert.deepEqual(
    selectedToolsOf(args).filter((name) => RESOURCE_TOOLS.includes(name)),
    [],
    `--tools: ${JSON.stringify(toolEntriesOf(args))}`,
  );
  const excluded = excludedOf(args);
  assert.ok(
    RESOURCE_TOOLS.every((name) => excluded.includes(name)),
    `--exclude-tools: ${JSON.stringify(excluded)}`,
  );
}

describe('buildChildInvocation never passes MCP resource tools', () => {
  it('[denied] passes no codemode-exposed resource tool and closes MCP when no server tool remains', () => {
    const args = childArgs(definition(), {
      active: ['read', 'codemode'],
      indirect: ['list_mcp_resources', 'read_mcp_resource', 'list_mcp_resource_templates'],
      ...MATCHED,
    });
    assertNoResourceTool(args);
    assert.deepEqual(selectedToolsOf(args), ['read', 'codemode']);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
    assert.ok(excludedOf(args).includes('mcp__*'), `--exclude-tools: ${JSON.stringify(excludedOf(args))}`);
  });

  it('[denied] passes no active direct resource tool selected by the definition', () => {
    const args = childArgs(definition({ tools: ['read', 'read_mcp_resource'] }), {
      active: ['read', 'read_mcp_resource'],
      indirect: [],
      ...MATCHED,
    });
    assertNoResourceTool(args);
    assert.deepEqual(selectedToolsOf(args), ['read']);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[denied] passes no list_mcp_resource_templates selected by the definition', () => {
    const args = childArgs(definition({ tools: ['codemode', 'list_mcp_resource_templates'] }), {
      active: ['read', 'codemode'],
      indirect: ['list_mcp_resource_templates'],
      ...MATCHED,
    });
    assertNoResourceTool(args);
    assert.deepEqual(selectedToolsOf(args), ['codemode']);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[denied] passes no resource tool when the parent can call server A but not server B', () => {
    // Server B was unavailable to the parent at spawn, so none of its tools is listed; a fresh child
    // could connect B, and the aggregate resource tools would read its resources under the same names.
    const args = childArgs(definition(), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__search', 'list_mcp_resources', 'read_mcp_resource', 'list_mcp_resource_templates'],
      ...MATCHED,
    });
    assertNoResourceTool(args);
    assert.deepEqual(selectedToolsOf(args), ['read', 'codemode', 'mcp__a__search']);
    assert.ok(!selectedToolsOf(args).some((name) => name.startsWith('mcp__b__')), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[denied] passes no resource tool when the parent has no reaching tool active', () => {
    const args = childArgs(definition(), { active: ['read'], indirect: ['list_mcp_resources'], ...MATCHED });
    assert.deepEqual(selectedToolsOf(args), ['read']);
    assert.ok(args.includes('--no-mcp'));
  });

  it('[denied] passes no resource tool the parent cannot call', () => {
    const args = childArgs(definition({ tools: ['codemode', 'list_mcp_resources', 'read_mcp_resource'] }), {
      active: ['read', 'codemode'],
      indirect: ['list_mcp_resources'],
      ...MATCHED,
    });
    assertNoResourceTool(args);
  });
});

describe('buildChildInvocation closes MCP when the child keeps no MCP-classified tool', () => {
  it('[denied] starts no MCP server for an empty selection after the binding check drops every tool', () => {
    const args = childArgs(definition({ tools: ['mcp__a__search'] }), {
      active: ['read', 'mcp__a__search'],
      indirect: [],
      ...MISMATCH,
    });
    assert.ok(args.includes('--no-tools'), `args: ${JSON.stringify(args)}`);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[denied] starts no MCP server for an empty selection', () => {
    const args = childArgs(definition({ tools: ['missing'] }), { active: ['read'], indirect: [], ...MATCHED });
    assert.ok(args.includes('--no-tools'), `args: ${JSON.stringify(args)}`);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[denied] starts no MCP server for a selection of only non-MCP tools', () => {
    const args = childArgs(definition({ tools: ['read', 'codemode'] }), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__search'],
      ...MATCHED,
    });
    assert.deepEqual(selectedToolsOf(args), ['read', 'codemode']);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });
});

// Agent tool level: trust is read from `ctx.isProjectTrusted()` and the saved decision in the spawning step.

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

function harness(allTools: ToolInfo[], trust: { trusted: boolean; savedDecision: boolean | undefined }) {
  const root = mkdtempSync(join(tmpdir(), 'child-mcp-binding-'));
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
    getActiveTools: () => ['read', 'codemode'],
    getAllTools: () => [...allTools],
    setActiveTools: noop,
  });
  const ctx = {
    cwd,
    mode: 'print',
    hasUI: false,
    ui: { theme: plainTheme, notify: noop, setStatus: noop, setWidget: noop, setTitle: noop, setWorkingMessage: noop },
    model: { provider: 'stub', id: 'parent-model' },
    isProjectTrusted: () => trust.trusted,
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
    projectTrustFacts: async () => ({ savedDecision: trust.savedDecision, approveFlag: false }),
  };
  shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

  return {
    spawns,
    async agent(): Promise<ToolResult> {
      createSubagentsExtension(deps)(pi);
      await emit('session_start', { reason: 'startup' }, ctx);
      const tool = tools.get('Agent');
      assert.ok(tool, 'Agent is registered');
      return tool.execute(
        'call_1',
        { description: 'Do it', prompt: 'p', subagent_type: 'general-purpose' },
        new AbortController().signal,
        undefined,
        ctx,
      );
    },
  };
}

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('\n');
const PARENT_TOOLS = [toolInfo('read', 'direct'), toolInfo('codemode', 'direct', true)];

describe('Agent checks the MCP binding at launch', () => {
  it('[denied] gives no MCP tool to the child of a parent trusted without a saved decision', async () => {
    const h = harness([...PARENT_TOOLS, toolInfo('mcp__a__search', 'codemode')], { trusted: true, savedDecision: undefined });
    const result = await h.agent();
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assertNoMcp(h.spawns[0]);
  });

  it('[denied] gives no MCP tool to the child once the saved trust decision is revoked', async () => {
    const h = harness([...PARENT_TOOLS, toolInfo('mcp__a__search', 'codemode')], { trusted: true, savedDecision: false });
    const result = await h.agent();
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assertNoMcp(h.spawns[0]);
  });

  it('[allowed] gives the MCP tool when the trust decision is saved', async () => {
    const h = harness([...PARENT_TOOLS, toolInfo('mcp__a__search', 'codemode')], { trusted: true, savedDecision: true });
    const result = await h.agent();
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.ok(h.spawns[0].includes('--approve'));
    assert.ok(selectedToolsOf(h.spawns[0]).includes('mcp__a__search'), `--tools: ${JSON.stringify(toolEntriesOf(h.spawns[0]))}`);
  });

  it('[denied] gives the general-purpose child no codemode-exposed resource tool', async () => {
    const h = harness([...PARENT_TOOLS, toolInfo('list_mcp_resources', 'codemode'), toolInfo('read_mcp_resource', 'codemode')], {
      trusted: true,
      savedDecision: true,
    });
    const result = await h.agent();
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assertNoResourceTool(h.spawns[0]);
    assert.ok(h.spawns[0].includes('--no-mcp'), `args: ${JSON.stringify(h.spawns[0])}`);
  });
});
