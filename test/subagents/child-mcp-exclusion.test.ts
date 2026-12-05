import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ParentState } from '../../extensions/subagents/invocation.ts';
import { MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';

// pi 1.8.0 classifies MCP tools by name (`dist/core/mcp-servers.js` `isMcpToolName`: `mcp__*` and
// the three resource tools), whichever extension registers them. `--no-mcp` only disables the
// built-in MCP extension (`dist/main.js`), so a tool another extension registers under those names
// survives it. Without an `mcp__` entry in `--tools`, the allowlist keeps every MCP-named tool
// (`dist/core/agent-session.js` `_isAllowedTool`), and codemode and tool_search reach it
// (`_getCallableTools`). The child's `--exclude-tools` therefore names the MCP namespace whenever
// its selected tools contain no `mcp__` name, and the resource tools it does not select.

const piModule = import.meta.resolve('@earendil-works/pi-coding-agent');
const { createToolNameMatcher, isMcpToolName } = (await import(new URL('./core/mcp-servers.js', piModule).href)) as {
  createToolNameMatcher: (entries: readonly string[]) => (name: string) => boolean;
  isMcpToolName: (name: string) => boolean;
};
const { applyToolModifiers, isToolModifier } = (await import(new URL('./core/settings-manager.js', piModule).href)) as {
  applyToolModifiers: (base: readonly string[], entries: readonly string[]) => string[];
  isToolModifier: (entry: unknown) => boolean;
};

const RESOURCE_TOOLS = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
const MCP_EXCLUSIONS = ['mcp__*', ...RESOURCE_TOOLS];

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

function parent(activeTools: string[], noMcp = false): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools,
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false, noMcp },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
}

function childArgs(def: AgentDefinition, activeTools: string[], noMcp = false): string[] {
  return buildChildInvocation({ definition: def, description: 'Review', parent: parent(activeTools, noMcp), systemPromptFile: '/tmp/p.md' })
    .args;
}

const excluded = (args: string[]) => parseArgs(args).excludeTools ?? [];
const sorted = (names: readonly string[]) => [...names].sort();

/**
 * The tools pi 1.8.0 keeps registered in the child among those extensions register, `--no-mcp`
 * aside (it does not reach a tool another extension registers):
 * - `dist/main.js:467-478`: `--no-tools` sets `noTools: "all"`; `--tools` and `--exclude-tools` pass through.
 * - `dist/core/sdk.js:148-158`: the allowlist is `--tools`, or `[]` under `--no-tools` without it; a
 *   `+name`/`-name` list is applied to the defaults (`[]` under `--no-tools`) and is an allowlist only
 *   under `--no-tools`.
 * - `dist/core/agent-session.js:236-241`: the allowlist filters MCP tools when it is empty or has an
 *   entry starting with `mcp__`.
 * - `dist/core/agent-session.js:1217-1223` (`_isAllowedTool`): an excluded match is dropped, an
 *   allowed match kept, and an unmatched tool kept only when `isMcpToolName` holds and the allowlist
 *   does not filter MCP tools.
 */
function registeredInChild(args: string[], registered: readonly string[]): string[] {
  const parsed = parseArgs(args);
  assert.deepEqual(parsed.diagnostics, []);
  const noToolsAll = parsed.noTools === true;
  const toolModifiers = parsed.tools?.some(isToolModifier) ? parsed.tools : undefined;
  const allowed = toolModifiers
    ? noToolsAll
      ? applyToolModifiers([], toolModifiers)
      : undefined
    : (parsed.tools ?? (noToolsAll ? [] : undefined));
  const isExcluded = parsed.excludeTools ? createToolNameMatcher(parsed.excludeTools) : undefined;
  const isAllowed = allowed ? createToolNameMatcher(allowed) : undefined;
  const filtersMcp = allowed !== undefined && (allowed.length === 0 || allowed.some((entry) => entry.startsWith('mcp__')));
  return registered.filter((name) => {
    if (isExcluded?.(name)) return false;
    if (!isAllowed || isAllowed(name)) return true;
    return !filtersMcp && isMcpToolName(name);
  });
}

describe('the child excludes the MCP namespace when it selects no mcp__ tool', () => {
  for (const [label, def, active, noMcp] of [
    ['the parent has codemode and no MCP tool', definition(), ['read', 'codemode'], false],
    [
      'the definition selects no MCP tool the parent has',
      definition({ tools: ['read', 'codemode'] }),
      ['read', 'codemode', 'mcp__a__x'],
      false,
    ],
    ['the parent runs with --no-mcp', definition(), ['read', 'tool_search'], true],
    ['the child gets no tools', definition({ tools: ['grep'] }), ['read'], false],
  ] as const) {
    it(`adds mcp__* and the resource tools to --exclude-tools when ${label}`, () => {
      const args = childArgs(def, [...active], noMcp);
      for (const entry of MCP_EXCLUSIONS) assert.ok(excluded(args).includes(entry), `${entry} in ${JSON.stringify(excluded(args))}`);
    });
  }

  it('excludes a parent-active resource tool the child does not select', () => {
    const args = childArgs(definition({ tools: ['read'] }), ['read', 'read_mcp_resource']);
    for (const entry of MCP_EXCLUSIONS) assert.ok(excluded(args).includes(entry), `${entry} in ${JSON.stringify(excluded(args))}`);
  });
});

describe('the child names its selected MCP tools exactly', () => {
  it('passes the selected mcp__ names in --tools and excludes neither them nor mcp__*', () => {
    const args = childArgs(definition(), ['read', 'codemode', 'mcp__a__x']);
    assert.ok((parseArgs(args).tools ?? []).includes('mcp__a__x'));
    assert.ok(!excluded(args).includes('mcp__*'), `mcp__* not in ${JSON.stringify(excluded(args))}`);
    assert.deepEqual(registeredInChild(args, ['read', 'codemode', 'mcp__a__x', 'mcp__a__y']), ['read', 'codemode', 'mcp__a__x']);
  });

  it('excludes the resource tools the child does not select', () => {
    const args = childArgs(definition(), ['read', 'mcp__a__x']);
    assert.deepEqual(sorted(excluded(args).filter((entry) => RESOURCE_TOOLS.includes(entry))), sorted(RESOURCE_TOOLS));
  });

  it('keeps a selected resource tool and excludes the other two', () => {
    const args = childArgs(definition(), ['read', 'mcp__a__x', 'read_mcp_resource']);
    assert.deepEqual(sorted(excluded(args).filter((entry) => RESOURCE_TOOLS.includes(entry))), [
      'list_mcp_resource_templates',
      'list_mcp_resources',
    ]);
    assert.deepEqual(registeredInChild(args, ['read', 'mcp__a__x', ...RESOURCE_TOOLS]), ['read', 'mcp__a__x', 'read_mcp_resource']);
  });
});

describe('a tool another extension registers in the MCP namespace', () => {
  // Regression: `--no-mcp` leaves such a tool registered, and codemode reaches every registered tool.
  const REGISTERED = ['read', 'codemode', 'mcp__x__y', ...RESOURCE_TOOLS];

  it('is not registered in a child with codemode selected and no mcp__ tool', () => {
    const args = childArgs(definition({ tools: ['read', 'codemode'] }), ['read', 'codemode']);
    assert.deepEqual(registeredInChild(args, REGISTERED), ['read', 'codemode']);
  });

  it('is not registered in a child that inherits codemode from a parent lacking that tool', () => {
    const args = childArgs(definition(), ['read', 'codemode']);
    assert.deepEqual(registeredInChild(args, REGISTERED), ['read', 'codemode']);
  });
});

describe('an MCP-classified tool whose name contains a line terminator', () => {
  // pi 1.8.0 classifies by `startsWith('mcp__')` (`dist/core/mcp-servers.js:37-39`), but a `*`
  // pattern becomes `.` without the `s` flag (`dist/core/mcp-servers.js:14-27`), which matches no
  // line terminator. Extension registration does not check names (`dist/core/extensions/loader.js:240-249`).
  const TERMINATORS = [
    ['\\n', '\n'],
    ['\\r', '\r'],
    ['\\u2028', '\u2028'],
    ['\\u2029', '\u2029'],
  ] as const;
  const mcpOnly = (names: readonly string[]) => names.filter(isMcpToolName);

  for (const [label, terminator] of TERMINATORS) {
    const odd = `mcp__x${terminator}y`;
    const REGISTERED = ['read', 'bash', 'codemode', 'tool_search', 'mcp__a__x', odd, ...RESOURCE_TOOLS];

    it(`is pi-classified as MCP and missed by pi's mcp__* pattern (${label})`, () => {
      assert.equal(isMcpToolName(odd), true);
      assert.equal(createToolNameMatcher(['mcp__*'])(odd), false);
    });

    for (const [setting, def, active] of [
      ['codemode selected and no mcp__ tool', definition({ tools: ['read', 'codemode'] }), ['read', 'codemode']],
      ['tool_search selected and no mcp__ tool', definition({ tools: ['read', 'tool_search'] }), ['read', 'tool_search']],
      ['codemode inherited from the parent', definition(), ['read', 'codemode']],
      ['a nonempty ordinary allowlist', definition({ tools: ['read', 'bash'] }), ['read', 'bash']],
      ['the odd name active in the parent but not representable', definition(), ['read', 'codemode', odd]],
      ['an mcp__ tool selected', definition(), ['read', 'codemode', 'mcp__a__x']],
    ] as const) {
      it(`is not registered in the child with ${setting} (${label})`, () => {
        const args = childArgs(def, [...active]);
        const selected = selectedToolsOf(args);
        const unselectedMcp = mcpOnly(registeredInChild(args, REGISTERED)).filter((name) => !selected.includes(name));
        assert.deepEqual(unselectedMcp, [], `unselected MCP tools registered: ${JSON.stringify(unselectedMcp)}`);
      });
    }
  }
});

describe('the child filters unselected MCP-classified names through an exact allowlist entry', () => {
  // pi filters MCP-classified tools through `--tools` only when an entry starts with `mcp__`
  // (`dist/core/agent-session.js:236-241`); the sentinel is that entry when the child selects none.
  for (const [label, def, active] of [
    ['codemode selected', definition({ tools: ['read', 'codemode'] }), ['read', 'codemode']],
    ['codemode inherited', definition(), ['read', 'codemode']],
    ['an ordinary allowlist', definition({ tools: ['read', 'bash'] }), ['read', 'bash']],
    ['the parent runs with --no-mcp', definition(), ['read', 'tool_search']],
    ['an unrepresentable mcp__ name the only MCP tool in the parent', definition(), ['read', 'mcp__x\ny']],
  ] as const) {
    it(`passes ${MCP_SENTINEL} in --tools and --exclude-tools with no mcp__ tool selected: ${label}`, () => {
      const args = childArgs(def, [...active], label === 'the parent runs with --no-mcp');
      assert.equal(toolEntriesOf(args).filter((entry) => entry === MCP_SENTINEL).length, 1, `one ${MCP_SENTINEL} in --tools`);
      assert.ok(excluded(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in ${JSON.stringify(excluded(args))}`);
    });
  }

  it(`passes ${MCP_SENTINEL} in neither list when an mcp__ tool is selected`, () => {
    const args = childArgs(definition(), ['read', 'codemode', 'mcp__a__x']);
    assert.ok(!toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} not in --tools`);
    assert.ok(!excluded(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} not in --exclude-tools`);
  });

  it('starts a child with no tools without the sentinel, since an empty allowlist filters MCP tools', () => {
    const args = childArgs(definition({ tools: ['grep'] }), ['read']);
    assert.equal(parseArgs(args).noTools, true);
    assert.deepEqual(toolEntriesOf(args), []);
    assert.deepEqual(registeredInChild(args, ['read', 'mcp__x__y', 'mcp__x\ny', MCP_SENTINEL, ...RESOURCE_TOOLS]), []);
  });

  it('keeps a tool registered under the sentinel name unregistered', () => {
    const args = childArgs(definition({ tools: ['read', 'codemode'] }), ['read', 'codemode']);
    assert.deepEqual(registeredInChild(args, ['read', 'codemode', MCP_SENTINEL]), ['read', 'codemode']);
  });
});
