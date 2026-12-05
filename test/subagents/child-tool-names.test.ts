import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ParentState } from '../../extensions/subagents/invocation.ts';

// A parent-active tool name reaches the child only when pi's CLI reads it back as that exact name.
// pi 1.8.0 parses `--tools` in `dist/cli/args.js` (`parseArgs`): it splits the value on `,`, trims
// each entry and drops empty ones, and rejects a list that mixes `+name`/`-name` modifiers with
// names (`getToolListError`). It then matches entries in `dist/core/mcp-servers.js`
// (`createToolNameMatcher`): an entry with `*` is an anchored pattern, any other an exact name.
// So a name is representable when it matches REPRESENTABLE: no comma, whitespace or `*`, and no
// leading `+` or `-`; `.`, `:` and `-` are literal in an exact name.
const REPRESENTABLE = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;

const piModule = import.meta.resolve('@earendil-works/pi-coding-agent');
const { createToolNameMatcher } = (await import(new URL('./core/mcp-servers.js', piModule).href)) as {
  createToolNameMatcher: (entries: readonly string[]) => (name: string) => boolean;
};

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
  return buildChildInvocation({ definition: def, description: 'Review', parent: parent(activeTools), systemPromptFile: '/tmp/p.md' }).args;
}

const REPRESENTABLE_NAMES = ['read', '_private', 'my-tool', 'ns:tool', 'mcp__srv__tool.v2', 'Tool9'];
const UNREPRESENTABLE_NAMES = [
  'a,b',
  ' read',
  'grep ',
  'two words',
  'tab\there',
  'line\nbreak',
  '*',
  'mcp__*',
  're*d',
  '+codemode',
  '-bash',
  'résumé',
  '.hidden',
];
const INVENTORY = [
  ...REPRESENTABLE_NAMES,
  ...UNREPRESENTABLE_NAMES,
  'edit',
  'write',
  'bash',
  'grep',
  'codemode',
  'a',
  'b',
  'mcp__other__tool',
];
const sorted = (names: readonly string[]) => [...names].sort();

/** The tools pi 1.8.0 would allow in the child, by its own parser and matcher. */
function allowedByPi(args: string[]): string[] {
  const parsed = parseArgs(args);
  assert.deepEqual(parsed.diagnostics, [], 'pi parses the child argv without diagnostics');
  if (parsed.tools === undefined) return parsed.noTools ? [] : INVENTORY;
  const isAllowed = createToolNameMatcher(parsed.tools);
  return INVENTORY.filter(isAllowed);
}

describe('the test model of representable names', () => {
  it('classifies the fixtures as intended', () => {
    assert.ok(REPRESENTABLE_NAMES.every((name) => REPRESENTABLE.test(name)));
    assert.ok(UNREPRESENTABLE_NAMES.every((name) => !REPRESENTABLE.test(name)));
  });
});

describe('buildChildInvocation passes only names pi reads back exactly', () => {
  it('gives the child exactly the representable parent-active names', () => {
    const args = childArgs(definition(), [...REPRESENTABLE_NAMES, ...UNREPRESENTABLE_NAMES]);
    assert.deepEqual(sorted(allowedByPi(args)), sorted(REPRESENTABLE_NAMES));
  });

  it('passes each representable name as its own --tools entry', () => {
    const args = childArgs(definition(), [...REPRESENTABLE_NAMES, ...UNREPRESENTABLE_NAMES]);
    assert.deepEqual(sorted(parseArgs(args).tools ?? []), sorted(REPRESENTABLE_NAMES));
  });

  for (const name of UNREPRESENTABLE_NAMES) {
    it(`drops the parent-active name ${JSON.stringify(name)}`, () => {
      const args = childArgs(definition(), ['edit', name]);
      assert.deepEqual(allowedByPi(args), ['edit']);
    });
  }

  it('drops an unrepresentable name a definition * pattern selects', () => {
    const args = childArgs(definition({ tools: ['*'] }), ['read', 'a,b', '*']);
    assert.deepEqual(allowedByPi(args), ['read']);
  });

  it('starts the child with --no-tools when only unrepresentable names remain', () => {
    const args = childArgs(definition(), ['a,b', '*', '+codemode']);
    const parsed = parseArgs(args);
    assert.equal(parsed.noTools, true, `--no-tools in ${JSON.stringify(args)}`);
    assert.equal(parsed.tools, undefined, 'no --tools entry');
    assert.deepEqual(allowedByPi(args), []);
  });
});
