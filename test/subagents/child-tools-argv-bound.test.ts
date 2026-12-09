import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import * as invocation from '../../extensions/subagents/invocation.ts';
import type { ParentState } from '../../extensions/subagents/invocation.ts';
import { flagValues, selectedToolsOf } from './fixtures/child-tool-args.ts';

// A child's `--tools` value lists every tool the parent can call by exact name, so it grows with the
// parent's indirect MCP inventory. Linux rejects one argument over 128 KiB and Windows a command line
// over 32,767 characters, and the spawn then fails with an error that names neither cause nor remedy.
// The launch checks the size first and fails with a message that does; it never drops a name to fit
// and never widens the allowlist to a pattern.

const { CHILD_TOOL_ARGS_MAX_BYTES } = invocation as unknown as { CHILD_TOOL_ARGS_MAX_BYTES: number };

const definition: AgentDefinition = {
  name: 'general-purpose',
  description: 'General work',
  systemPrompt: 'You do general work.',
  background: false,
  source: 'user',
  filePath: '/home/u/.pi/agent/agents/general-purpose.md',
};

const ACTIVE = ['read', 'codemode'];

function parent(indirectTools: string[]): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools: ACTIVE,
    indirectTools,
    reachingTools: ['codemode'],
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
}

const build = (indirectTools: string[]) =>
  invocation.buildChildInvocation({
    definition,
    description: 'Do the work',
    parent: parent(indirectTools),
    systemPromptFile: '/tmp/prompt.md',
  });

/** UTF-8 bytes of the `--tools` and `--exclude-tools` values a child with these indirect tools carries. */
function toolArgBytes(indirectTools: string[]): number {
  const tools = invocation.computeToolSet(definition, ACTIVE, indirectTools, ['codemode']);
  const excluded = invocation.computeExcludedTools(definition, tools);
  return Buffer.byteLength(tools.join(','), 'utf8') + Buffer.byteLength(excluded.join(','), 'utf8');
}

/** Indirect MCP tool names, at most 64 characters like pi's, whose tool arguments total exactly `bytes`. */
function inventoryOf(bytes: number): string[] {
  const names: string[] = [];
  const name = (index: number, length: number) => {
    const head = `mcp__srv__t${index}_`;
    return head + 'x'.repeat(length - head.length);
  };
  names.push(name(0, 64));
  // Each further name adds its length and one comma; two names between 29 and 62 characters finish it.
  while (bytes - toolArgBytes(names) >= 125) names.push(name(names.length, 64));
  const remaining = bytes - toolArgBytes(names);
  const first = Math.floor((remaining - 2) / 2);
  names.push(name(names.length, first), name(names.length + 1, remaining - 2 - first));
  assert.equal(toolArgBytes(names), bytes);
  return names;
}

describe('the size of the tool arguments a child is started with', () => {
  it('names a byte cap that fits a Windows command line', () => {
    assert.equal(typeof CHILD_TOOL_ARGS_MAX_BYTES, 'number');
    assert.ok(CHILD_TOOL_ARGS_MAX_BYTES > 0 && CHILD_TOOL_ARGS_MAX_BYTES < 32_767);
  });

  it('starts a child whose tool arguments total exactly the cap, with every name', () => {
    const names = inventoryOf(CHILD_TOOL_ARGS_MAX_BYTES);
    const { args } = build(names);
    const selected = selectedToolsOf(args);
    for (const name of names) assert.ok(selected.includes(name), `${name} reaches the child`);
    const sizes = [...flagValues(args, '--tools'), ...flagValues(args, '--exclude-tools')].map((value) => Buffer.byteLength(value));
    assert.equal(
      sizes.reduce((sum, size) => sum + size, 0),
      CHILD_TOOL_ARGS_MAX_BYTES,
    );
  });

  it('fails the launch, naming the cause and the remedy, one byte over the cap', () => {
    const names = inventoryOf(CHILD_TOOL_ARGS_MAX_BYTES + 1);
    assert.throws(
      () => build(names),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(String(CHILD_TOOL_ARGS_MAX_BYTES)), 'names the cap');
        assert.match(error.message, /`tools`/, "names the definition's tools field as a remedy");
        assert.match(error.message, /MCP/, 'names the exposed MCP tools as a remedy');
        assert.ok(!error.message.includes(names[0] ?? ''), 'does not list the tool names');
        assert.ok(Buffer.byteLength(error.message) <= 1024, 'stays short');
        return true;
      },
    );
  });

  it('fails rather than dropping names or widening the allowlist far over the cap', () => {
    // About 2,500 names of 60 bytes: over Linux's 128 KiB limit for one argument.
    const names = Array.from({ length: 2_500 }, (_, i) => `mcp__srv__tool_${String(i).padStart(4, '0')}_${'x'.repeat(40)}`);
    assert.throws(() => build(names), /`tools`/);
  });

  it('fails naming both definition lists, not every callable tool, when only the excluded tools overflow', () => {
    // 500 excluded names of 60 bytes: over the cap on the exclusion list alone, with a one-tool allowlist.
    const disallowedTools = Array.from({ length: 500 }, (_, i) => `excluded_tool_${String(i).padStart(4, '0')}_${'x'.repeat(41)}`);
    const narrow: AgentDefinition = { ...definition, tools: ['read'], disallowedTools };
    assert.throws(
      () =>
        invocation.buildChildInvocation({
          definition: narrow,
          description: 'Do the work',
          parent: parent([]),
          systemPromptFile: '/tmp/p.md',
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /`tools`/, "names the definition's tools field");
        assert.match(error.message, /`disallowedTools`/, "names the definition's disallowedTools field");
        assert.doesNotMatch(error.message, /because it would get every tool/i, 'does not blame every callable tool');
        assert.ok(!error.message.includes(disallowedTools[0] ?? ''), 'does not list the tool names');
        assert.ok(Buffer.byteLength(error.message) <= 1024, 'stays short');
        return true;
      },
    );
  });

  it('measures the definition`s excluded tools too', () => {
    const names = inventoryOf(CHILD_TOOL_ARGS_MAX_BYTES - 10);
    const wide: AgentDefinition = { ...definition, disallowedTools: ['bash', 'write'] };
    assert.throws(() =>
      invocation.buildChildInvocation({
        definition: wide,
        description: 'Do the work',
        parent: parent(names),
        systemPromptFile: '/tmp/p.md',
      }),
    );
  });
});
