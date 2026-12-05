import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { SubagentsExtensionDeps } from '../../extensions/subagents/index.ts';
import {
  buildChildInvocation,
  computeToolSet,
  type ChildInvocationInput,
  type ParentState,
} from '../../extensions/subagents/invocation.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { captureRegistrations, fakeEvents, fakePi } from '../helpers/fake-pi.ts';

registerPiStubs();
const { createSubagentsExtension } = await import('../../extensions/subagents/index.ts');

// Issue #85: a child's MCP tools are limited to the MCP tools active in the main session at launch,
// and with definition `tools`, to those the definition selects among them.
//
// pi 1.8.0 keeps MCP tools that `--tools` does not name: `docs/cli.md#mcp-tools`. A child reaches
// every MCP tool pi registers, through codemode or tool_search, whatever is declared to the model
// (`dist/core/agent-session.js` `_getCallableTools`). `mcpToolsReachableBy` models which MCP tools
// pi 1.8.0 registers for a command line, so these tests hold whichever flags express the limit.

/**
 * pi 1.8.0's registration filter for MCP tools, from the child's argv:
 * - `dist/main.js:467-468`: `--no-tools` sets `noTools: "all"`.
 * - `dist/main.js:710`: `--no-mcp` disables the built-in MCP extension, so no MCP tool exists.
 * - `dist/core/sdk.js:148-159`: the allowlist is `--tools`, or `[]` under `--no-tools` without it;
 *   a `+name`/`-name` list is no allowlist unless `--no-tools` is set.
 * - `dist/core/agent-session.js:236-241,1217-1223` (`_isAllowedTool`): `--exclude-tools` drops a match;
 *   an allowlist keeps a match; it keeps an unmatched MCP tool unless it is empty or has an `mcp__` entry.
 * - `dist/core/mcp-servers.js:14-39`: exact names or anchored `*` patterns; MCP tools are `mcp__*` and
 *   the three resource tools.
 */
function mcpToolsReachableBy(args: readonly string[], inventory: readonly string[]): string[] {
  const values = (...flags: string[]) =>
    args.flatMap((arg, i) => (flags.includes(arg) ? [args[i + 1] ?? ''] : [])).flatMap((value) => value.split(',').filter(Boolean));
  const has = (...flags: string[]) => args.some((arg) => flags.includes(arg));
  if (has('--no-mcp')) return [];

  const tools = has('--tools', '-t') ? values('--tools', '-t') : undefined;
  const noTools = has('--no-tools', '-nt');
  const modifiers = tools?.some((entry) => entry.startsWith('+') || entry.startsWith('-'));
  const allowed = modifiers
    ? noTools
      ? tools!.filter((entry) => entry.startsWith('+')).map((entry) => entry.slice(1))
      : undefined
    : (tools ?? (noTools ? [] : undefined));
  const isExcluded = matcher(values('--exclude-tools', '-xt'));
  const isAllowed = allowed ? matcher(allowed) : undefined;
  const filtersMcp = allowed !== undefined && (allowed.length === 0 || allowed.some((entry) => entry.startsWith('mcp__')));

  return inventory
    .filter(isMcpToolName)
    .filter((name) => !isExcluded(name) && (!isAllowed || isAllowed(name) || !filtersMcp))
    .sort();
}

function matcher(entries: readonly string[]): (name: string) => boolean {
  const names = new Set(entries.filter((entry) => !entry.includes('*')));
  const patterns = entries
    .filter((entry) => entry.includes('*'))
    .map(
      (entry) =>
        new RegExp(
          `^${entry
            .split('*')
            .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
            .join('.*')}$`,
        ),
    );
  return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
const isMcpToolName = (name: string) => name.startsWith('mcp__') || RESOURCE_TOOLS.includes(name);

/** Every tool the child's pi could register: the parent's MCP servers connect in the child too. */
const INVENTORY = ['read', 'bash', 'codemode', 'tool_search', 'mcp__a__x', 'mcp__a__y', 'mcp__b__z', ...RESOURCE_TOOLS];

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

function parent(activeTools: string[]): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools,
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
}

function childArgs(def: AgentDefinition, activeTools: string[]): string[] {
  const invocation: ChildInvocationInput = {
    definition: def,
    description: 'Review the diff',
    parent: parent(activeTools),
    systemPromptFile: '/tmp/prompt.md',
  };
  return buildChildInvocation(invocation).args;
}

describe('computeToolSet selects MCP tools only among the parent active tools', () => {
  it('selects only the parent-active MCP tools a definition pattern matches', () => {
    const active = ['read', 'mcp__a__x', 'mcp__b__z'];
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'mcp__a__*'] }), active), ['read', 'mcp__a__x']);
  });

  it('drops an MCP tool the definition names when the parent does not have it active', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'mcp__a__y'] }), ['read', 'mcp__a__x']), ['read']);
  });
});

describe('buildChildInvocation limits the child MCP tools to the parent active ones', () => {
  for (const [label, active] of [
    ['only built-in tools', ['read', 'bash']],
    ['codemode but no MCP tool', ['read', 'codemode']],
    ['tool_search but no MCP tool', ['read', 'tool_search']],
    ['codemode and tool_search but no MCP tool', ['read', 'codemode', 'tool_search']],
  ] as const) {
    it(`gives the child no MCP tool when the parent has ${label} active`, () => {
      assert.deepEqual(mcpToolsReachableBy(childArgs(definition(), [...active]), INVENTORY), []);
    });
  }

  it('gives the child no MCP tool when the parent has no active tools', () => {
    assert.deepEqual(mcpToolsReachableBy(childArgs(definition(), []), INVENTORY), []);
  });

  it('gives the child only mcp__a__x when the parent has mcp__a__x active but not mcp__a__y', () => {
    const args = childArgs(definition(), ['read', 'codemode', 'mcp__a__x']);
    assert.deepEqual(mcpToolsReachableBy(args, INVENTORY), ['mcp__a__x']);
  });

  it('keeps a parent-active resource tool and no other MCP tool', () => {
    const args = childArgs(definition(), ['read', 'read_mcp_resource']);
    const reachable = mcpToolsReachableBy(args, INVENTORY);
    assert.ok(
      reachable.every((name) => name === 'read_mcp_resource'),
      `reachable: ${JSON.stringify(reachable)}`,
    );
  });

  it('gives the child only the parent-active MCP tools a definition mcp__a__* pattern selects', () => {
    const args = childArgs(definition({ tools: ['read', 'mcp__a__*'] }), ['read', 'mcp__a__x', 'mcp__b__z']);
    assert.deepEqual(mcpToolsReachableBy(args, INVENTORY), ['mcp__a__x']);
  });

  it('gives the child no MCP tool when the definition selects none of the parent-active ones', () => {
    const args = childArgs(definition({ tools: ['read', 'codemode'] }), ['read', 'codemode', 'mcp__a__x']);
    assert.deepEqual(mcpToolsReachableBy(args, INVENTORY), []);
  });

  it('gives the child no MCP tool when the definition lists an MCP pattern the parent has nothing for', () => {
    const args = childArgs(definition({ tools: ['read', 'mcp__a__*'] }), ['read', 'mcp__b__z']);
    assert.deepEqual(mcpToolsReachableBy(args, INVENTORY), []);
  });

  it('gives the child no MCP tool when disallowedTools removes the only parent-active one', () => {
    const args = childArgs(definition({ disallowedTools: ['mcp__a__x'] }), ['read', 'mcp__a__x']);
    assert.deepEqual(mcpToolsReachableBy(args, INVENTORY), []);
  });

  it('gives the child no MCP tool when the parent has only subagent tools', () => {
    assert.deepEqual(mcpToolsReachableBy(childArgs(definition(), ['Agent', 'SendMessage', 'TaskStop']), INVENTORY), []);
  });
});

// Agent tool level: the parent's active tools come from `pi.getActiveTools()` (extensions/subagents/index.ts).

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

function harness(activeTools: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'child-mcp-tools-'));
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

describe('Agent starts a child with no MCP tool the main session lacks', () => {
  it('gives the general-purpose child no MCP tool when the parent has codemode but no MCP tool active', async () => {
    const h = harness(['read', 'bash', 'codemode', 'tool_search']);
    await h.start();
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(mcpToolsReachableBy(h.spawns[0], INVENTORY), []);
  });

  it('gives the general-purpose child only mcp__a__x when the parent has mcp__a__x active', async () => {
    const h = harness(['read', 'codemode', 'mcp__a__x']);
    await h.start();
    const result = await h.agent('general-purpose');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(mcpToolsReachableBy(h.spawns[0], INVENTORY), ['mcp__a__x']);
  });

  it('gives the explore child no MCP tool when the parent has no MCP tool active', async () => {
    const h = harness(['read', 'grep', 'find', 'codemode']);
    await h.start();
    const result = await h.agent('explore');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(mcpToolsReachableBy(h.spawns[0], INVENTORY), []);
  });

  it('gives a definition listing mcp__a__* only the parent-active mcp__a__ tools', async () => {
    const h = harness(['read', 'mcp__a__x', 'mcp__b__z']);
    writeDefinition(h.userAgents, 'searcher', 'read, mcp__a__*');
    await h.start();
    const result = await h.agent('searcher');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(mcpToolsReachableBy(h.spawns[0], INVENTORY), ['mcp__a__x']);
  });

  it('gives a definition listing no MCP tool no MCP tool, though the parent has one active', async () => {
    const h = harness(['read', 'codemode', 'mcp__a__x']);
    writeDefinition(h.userAgents, 'reader', 'read, codemode');
    await h.start();
    const result = await h.agent('reader');
    assert.notEqual(result.isError, true, textOf(result));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(mcpToolsReachableBy(h.spawns[0], INVENTORY), []);
  });
});
