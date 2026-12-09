import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { ToolExposure, ToolInfo } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import * as invocation from '../../extensions/subagents/invocation.ts';
import type { ChildInvocationInput, ParentState } from '../../extensions/subagents/invocation.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { MCP_SENTINEL, excludedOf, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

// Issue #15: an MCP tool with the default `codemode` exposure is callable by the parent through its
// active `codemode` (or `tool_search`, for `deferred`) without being active. pi 1.8.0 lists it in
// `pi.getAllTools()` with its exposure; a tool that reaches others carries `reachesTools`
// (`docs/extensions.md`, `dist/core/agent-session.js` `_getCallableTools`). A child keeps such a tool,
// by exact name, when it keeps a tool that reaches it; it never gets a tool the parent cannot call.

function toolInfo(name: string, exposure: ToolExposure, reaches = false): ToolInfo {
  return {
    name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    exposure,
    sourceInfo: { path: `<${name}>`, source: 'test', scope: 'user', origin: 'top-level' },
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

interface Reach {
  active: string[];
  indirect: string[];
  reaching: string[];
}

function parent({ active, indirect, reaching }: Reach): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools: active,
    indirectTools: indirect,
    reachingTools: reaching,
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
}

function childArgs(def: AgentDefinition, reach: Reach): string[] {
  const input: ChildInvocationInput = {
    definition: def,
    description: 'Review the diff',
    parent: parent(reach),
    systemPromptFile: '/tmp/prompt.md',
  };
  return invocation.buildChildInvocation(input).args;
}

const CODEMODE_REACH: Reach = { active: ['read', 'codemode'], indirect: ['mcp__a__x'], reaching: ['codemode'] };

describe('parentToolReach reads what the parent can call through codemode', () => {
  it('[allowed] lists codemode- and deferred-exposed tools as indirect and tools with reachesTools as reaching', () => {
    const reach = invocation.parentToolReach([
      toolInfo('read', 'direct'),
      toolInfo('codemode', 'direct', true),
      toolInfo('tool_search', 'direct', true),
      toolInfo('mcp__a__x', 'codemode'),
      toolInfo('mcp__b__z', 'deferred'),
    ]);
    assert.deepEqual([...reach.indirectTools].sort(), ['mcp__a__x', 'mcp__b__z']);
    assert.deepEqual([...reach.reachingTools].sort(), ['codemode', 'tool_search']);
  });

  it('[denied] does not list hidden, direct or model-only tools as indirect', () => {
    const reach = invocation.parentToolReach([
      toolInfo('codemode', 'direct', true),
      toolInfo('mcp__a__x', 'codemode'),
      toolInfo('mcp__a__hidden', 'hidden'),
      toolInfo('mcp__a__direct', 'direct'),
      toolInfo('mcp__a__model', 'model-only'),
    ]);
    assert.deepEqual(reach.indirectTools, ['mcp__a__x']);
  });
});

describe('computeToolSet keeps the tools the parent calls through codemode', () => {
  it('[allowed] gives a child without a tools list the codemode-only MCP tool', () => {
    const tools = invocation.computeToolSet(definition(), ['read', 'codemode'], ['mcp__a__x'], ['codemode']);
    assert.ok(tools.includes('mcp__a__x'), `tools: ${JSON.stringify(tools)}`);
  });

  it('[allowed] narrows indirect tools by the definition pattern', () => {
    const tools = invocation.computeToolSet(
      definition({ tools: ['codemode', 'mcp__a__*'] }),
      ['read', 'codemode'],
      ['mcp__a__x', 'mcp__b__y'],
      ['codemode'],
    );
    assert.deepEqual(tools, ['codemode', 'mcp__a__x']);
  });

  it('[allowed] gives a deferred-exposed tool when the parent has tool_search active', () => {
    const tools = invocation.computeToolSet(definition(), ['read', 'tool_search'], ['mcp__a__x'], ['tool_search']);
    assert.ok(tools.includes('mcp__a__x'), `tools: ${JSON.stringify(tools)}`);
  });

  it('[denied] drops indirect tools when the parent has no reaching tool active', () => {
    const tools = invocation.computeToolSet(definition(), ['read'], ['mcp__a__x'], ['codemode']);
    assert.deepEqual(tools, ['read']);
  });

  it('[denied] drops indirect tools when the child keeps no reaching tool', () => {
    const tools = invocation.computeToolSet(
      definition({ disallowedTools: ['codemode'] }),
      ['read', 'codemode'],
      ['mcp__a__x'],
      ['codemode'],
    );
    assert.deepEqual(tools, ['read']);
  });

  it('[denied] drops an indirect tool the definition disallows', () => {
    const tools = invocation.computeToolSet(
      definition({ disallowedTools: ['mcp__a__*'] }),
      ['read', 'codemode'],
      ['mcp__a__x'],
      ['codemode'],
    );
    assert.deepEqual(tools, ['read', 'codemode']);
  });

  it('[denied] drops a tool the definition names that the parent cannot call', () => {
    const tools = invocation.computeToolSet(
      definition({ tools: ['codemode', 'mcp__a__x', 'mcp__a__y'] }),
      ['read', 'codemode'],
      ['mcp__a__x'],
      ['codemode'],
    );
    assert.deepEqual(tools, ['codemode', 'mcp__a__x']);
  });

  it('[denied] keeps excluding the subagent tools registered with codemode exposure', () => {
    const tools = invocation.computeToolSet(
      definition(),
      ['read', 'codemode'],
      ['Agent', 'SendMessage', 'TaskStop', 'mcp__a__x'],
      ['codemode'],
    );
    assert.deepEqual(tools, ['read', 'codemode', 'mcp__a__x']);
  });
});

describe('buildChildInvocation passes codemode-only MCP tools by exact name', () => {
  it('[allowed] names the codemode-only MCP tool in --tools without --no-mcp or an MCP exclusion', () => {
    const args = childArgs(definition(), CODEMODE_REACH);
    assert.ok(selectedToolsOf(args).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
    assert.ok(!toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} not in --tools`);
    assert.ok(!excludedOf(args).includes('mcp__*'), `--exclude-tools: ${JSON.stringify(excludedOf(args))}`);
  });

  it('[allowed] keeps --approve as decided by project trust', () => {
    const args = childArgs(definition(), CODEMODE_REACH);
    assert.ok(args.includes('--approve'));
    assert.ok(!args.includes('--no-approve'));
  });

  it('[denied] keeps --no-mcp and the MCP exclusion when the parent has no reaching tool active', () => {
    const args = childArgs(definition(), { active: ['read'], indirect: ['mcp__a__x'], reaching: ['codemode'] });
    assert.ok(!selectedToolsOf(args).includes('mcp__a__x'));
    assert.ok(args.includes('--no-mcp'));
    assert.ok(excludedOf(args).includes('mcp__*'));
  });

  it('[denied] passes no MCP tool to a definition that selects codemode but no MCP entry', () => {
    const args = childArgs(definition({ tools: ['read', 'codemode'] }), CODEMODE_REACH);
    assert.deepEqual(
      selectedToolsOf(args).filter((name) => name.startsWith('mcp__')),
      [],
    );
    assert.ok(args.includes('--no-mcp'));
  });

  it('[denied] passes no MCP tool when the definition disallows codemode', () => {
    const args = childArgs(definition({ disallowedTools: ['codemode'] }), CODEMODE_REACH);
    assert.ok(!selectedToolsOf(args).includes('mcp__a__x'));
    assert.ok(args.includes('--no-mcp'));
  });

  it('[denied] keeps a disallowed MCP pattern in --exclude-tools and the tool out of --tools', () => {
    const args = childArgs(definition({ disallowedTools: ['mcp__a__*'] }), CODEMODE_REACH);
    assert.ok(!selectedToolsOf(args).includes('mcp__a__x'));
    assert.ok(excludedOf(args).includes('mcp__a__*'));
  });

  it('[denied] passes only the selected tool of a server, and no pattern in --tools', () => {
    const args = childArgs(definition({ tools: ['codemode', 'mcp__a__x'] }), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__x', 'mcp__a__y'],
      reaching: ['codemode'],
    });
    assert.deepEqual(selectedToolsOf(args), ['codemode', 'mcp__a__x']);
    assert.ok(
      toolEntriesOf(args).every((entry) => !entry.includes('*')),
      `--tools: ${JSON.stringify(toolEntriesOf(args))}`,
    );
  });

  it('[denied] drops an indirect tool whose name --tools cannot represent', () => {
    const args = childArgs(definition(), {
      active: ['read', 'codemode'],
      indirect: ['mcp__a__x', 'mcp__a__bad,read'],
      reaching: ['codemode'],
    });
    assert.ok(selectedToolsOf(args).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!toolEntriesOf(args).some((entry) => entry.startsWith('mcp__a__bad')));
  });

  it('[denied] passes no indirect tool when the only reaching tool has a name --tools cannot represent', () => {
    const args = childArgs(definition(), { active: ['read', 'bad name'], indirect: ['mcp__a__x'], reaching: ['bad name'] });
    assert.ok(!selectedToolsOf(args).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });

  it('[allowed] passes the indirect tool when a representable reaching tool survives beside one that is not', () => {
    const args = childArgs(definition(), {
      active: ['read', 'bad name', 'codemode'],
      indirect: ['mcp__a__x'],
      reaching: ['bad name', 'codemode'],
    });
    assert.ok(selectedToolsOf(args).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(args))}`);
    assert.ok(!args.includes('--no-mcp'), `args: ${JSON.stringify(args)}`);
  });
});

// Agent tool level: the parent's tools come from `pi.getActiveTools()` and `pi.getAllTools()`
// (extensions/subagents/index.ts), read in the step that spawns the child.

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

/**
 * `allTools` is what `pi.getAllTools()` returns; `atTrust`, when given, replaces it once the
 * launch's trust read resolves, the last asynchronous step before the child spawns.
 */
function harness(activeTools: string[], allTools: ToolInfo[], atTrust?: ToolInfo[]) {
  const root = mkdtempSync(join(tmpdir(), 'child-codemode-mcp-'));
  tempDirs.push(root);
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent-home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  let registered = allTools;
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
    getActiveTools: () => [...activeTools],
    getAllTools: () => [...registered],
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
      await Promise.resolve();
      if (atTrust) registered = atTrust;
      return { savedDecision: true, approveFlag: false };
    },
  };
  shutdowns.push(() => emit('session_shutdown', { reason: 'quit' }, ctx));

  return {
    spawns,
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

const PARENT_TOOLS = [toolInfo('read', 'direct'), toolInfo('codemode', 'direct', true)];

describe('Agent gives a child the MCP tools the parent calls through codemode', () => {
  it('[allowed] gives the general-purpose child a codemode-exposed MCP tool by exact name', async () => {
    const h = harness(['read', 'codemode'], [...PARENT_TOOLS, toolInfo('mcp__a__x', 'codemode')]);
    await h.start();
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.ok(selectedToolsOf(h.spawns[0]).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(h.spawns[0]))}`);
    assert.ok(!h.spawns[0].includes('--no-mcp'));
  });

  it('[allowed] reads the parent tools in the step that spawns the child', async () => {
    const h = harness(['read', 'codemode'], PARENT_TOOLS, [...PARENT_TOOLS, toolInfo('mcp__a__x', 'codemode')]);
    await h.start();
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.ok(selectedToolsOf(h.spawns[0]).includes('mcp__a__x'), `--tools: ${JSON.stringify(toolEntriesOf(h.spawns[0]))}`);
  });

  it('[denied] gives the child no hidden, inactive direct or model-only MCP tool', async () => {
    const h = harness(
      ['read', 'codemode'],
      [
        ...PARENT_TOOLS,
        toolInfo('mcp__a__x', 'codemode'),
        toolInfo('mcp__a__hidden', 'hidden'),
        toolInfo('mcp__a__direct', 'direct'),
        toolInfo('mcp__a__model', 'model-only'),
      ],
    );
    await h.start();
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(
      selectedToolsOf(h.spawns[0]).filter((name) => name.startsWith('mcp__')),
      ['mcp__a__x'],
    );
  });

  it('[denied] gives a definition no MCP tool the parent does not have', async () => {
    const h = harness(['read', 'codemode'], [...PARENT_TOOLS, toolInfo('mcp__a__x', 'codemode')]);
    mkdirSync(h.userAgents, { recursive: true });
    writeFileSync(
      join(h.userAgents, 'searcher.md'),
      '---\nname: searcher\ndescription: Searches.\ntools: codemode, mcp__a__x, mcp__a__y\n---\nYou search.\n',
    );
    await h.start();
    const result = await h.agent('searcher');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(selectedToolsOf(h.spawns[0]), ['codemode', 'mcp__a__x']);
  });
});
