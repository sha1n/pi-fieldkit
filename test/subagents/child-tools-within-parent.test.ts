import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import {
  buildChildInvocation,
  computeToolSet,
  type ChildInvocationInput,
  type ParentState,
} from '../../extensions/subagents/invocation.ts';
import { excludedOf, MCP_SENTINEL, selectedToolsOf, toolEntriesOf } from './fixtures/child-tool-args.ts';

// Issue #85: a subagent never gets a tool that is not active in the main session at launch.
// Definition entries follow pi's `--tools` matching (pi 1.8.0, `dist/core/mcp-servers.js`,
// `createToolNameMatcher`/`toolPatternRegExp`): an entry without `*` is an exact name; with `*`,
// it is anchored and `*` matches any characters, every other character literally.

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

function input(def: AgentDefinition, activeTools: string[]): ChildInvocationInput {
  return { definition: def, description: 'Review the diff', parent: parent(activeTools), systemPromptFile: '/tmp/prompt.md' };
}

const sorted = (names: readonly string[]) => [...names].sort();
// Without a selected mcp__ tool, the child also excludes the MCP namespace (child-mcp-exclusion.test.ts).
const MCP_EXCLUSIONS = ['mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

const PARENT = ['read', 'bash', 'edit', 'write', 'Agent', 'SendMessage', 'TaskStop'];

describe('computeToolSet keeps a definition within the parent active tools', () => {
  it('drops listed tools the parent does not have', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'bash'] }), ['read', 'grep']), ['read']);
  });

  it('returns no tools when the parent has none of the listed tools', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'grep'] }), ['bash', 'edit']), []);
  });

  it('returns no tools when the parent has no active tools', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'Agent'] }), []), []);
  });

  it('selects the parent tools a * pattern matches', () => {
    const active = ['read', 'mcp__radius__search', 'mcp__radius__fetch', 'mcp__other__search'];
    assert.deepEqual(sorted(computeToolSet(definition({ tools: ['mcp__radius__*'] }), active)), [
      'mcp__radius__fetch',
      'mcp__radius__search',
    ]);
  });

  it('expands * to the parent active tools without the subagent tools', () => {
    assert.deepEqual(sorted(computeToolSet(definition({ tools: ['*'] }), PARENT)), ['bash', 'edit', 'read', 'write']);
  });

  it('anchors patterns at both ends, as pi does', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['*ep'] }), ['grep', 'grepx', 'read']), ['grep']);
    assert.deepEqual(computeToolSet(definition({ tools: ['gr*'] }), ['agrep', 'grep']), ['grep']);
  });

  it('matches characters other than * literally', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['a.c', 'x+*'] }), ['abc', 'xxy', 'a.c', 'x+y']), ['a.c', 'x+y']);
  });

  it('lists a tool once when several entries select it', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'r*', '*'] }), ['read']), ['read']);
  });

  it('removes disallowedTools and the subagent tools from what a pattern selects', () => {
    assert.deepEqual(sorted(computeToolSet(definition({ tools: ['*'], disallowedTools: ['bash'] }), PARENT)), ['edit', 'read', 'write']);
  });

  it('never admits a subagent tool the definition lists, even when the parent has it', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'Agent', 'TaskStop'] }), PARENT), ['read']);
  });

  it('still inherits the parent active tools when the definition lists none', () => {
    assert.deepEqual(computeToolSet(definition({ disallowedTools: ['edit'] }), PARENT), ['read', 'bash', 'write']);
  });
});

describe('buildChildInvocation passes only tools within the parent active tools', () => {
  it('omits a listed tool the parent does not have from --tools', () => {
    const { args } = buildChildInvocation(input(definition({ tools: ['read', 'grep', 'bash'] }), PARENT));
    assert.deepEqual(sorted(selectedToolsOf(args)), ['bash', 'read']);
    assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
  });

  it('passes the concrete tools a pattern selects, not the pattern', () => {
    const { args } = buildChildInvocation(input(definition({ tools: ['*'], disallowedTools: ['bash'] }), PARENT));
    assert.deepEqual(sorted(selectedToolsOf(args)), ['edit', 'read', 'write']);
    assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    assert.deepEqual(sorted(excludedOf(args)), sorted(['bash', 'Agent', 'SendMessage', 'TaskStop', ...MCP_EXCLUSIONS, MCP_SENTINEL]));
  });

  // pi 1.8.0 documents `--no-tools` as "Starts with all built-in, extension, custom, and MCP tools
  // disabled" (docs/cli.md); `dist/core/sdk.js` then uses an empty allowlist. An empty `--tools`
  // value is undocumented.
  for (const [label, def, active] of [
    ['the definition lists only tools the parent lacks', definition({ tools: ['grep'] }), ['read']],
    ['the parent has no active tools', definition(), []],
    ['the parent has only subagent tools', definition(), ['Agent', 'SendMessage', 'TaskStop']],
    ['disallowedTools removes every selected tool', definition({ tools: ['read'], disallowedTools: ['read'] }), ['read']],
  ] as const) {
    it(`starts the child with --no-tools when ${label}`, () => {
      const { args } = buildChildInvocation(input(def, [...active]));
      assert.ok(args.includes('--no-tools'), `--no-tools in ${JSON.stringify(args)}`);
      assert.deepEqual(toolEntriesOf(args), [], 'no --tools entry, the sentinel included');
    });
  }

  it('keeps --exclude-tools unchanged when the child gets no tools', () => {
    const { args } = buildChildInvocation(input(definition({ tools: ['grep'], disallowedTools: ['bash'] }), ['read']));
    assert.deepEqual(sorted(excludedOf(args)), sorted(['bash', 'Agent', 'SendMessage', 'TaskStop', ...MCP_EXCLUSIONS]));
  });
});
