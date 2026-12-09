import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type AgentDefinition, discoverDefinitions } from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ChildInvocationInput, type ParentState } from '../../extensions/subagents/invocation.ts';

// Pi 1.8.0 has no tool-name grammar for `--tools` or `--exclude-tools`: it splits the value on commas and trims the
// entries (dist/cli/args.js:151-169) and checks only `+name`/`-name` modifiers and patterns
// (dist/core/settings-manager.js:45-55). A definition's `tools` entries only select among the main session's
// tools, while its `disallowedTools` entries become the child's `--exclude-tools` value as written.

const ENTRY_SUFFIX = '": expected a tool name without control characters, commas, whitespace, or a leading + or -';
const CHILD_TOOL_NAME_ERROR =
  'The subagent cannot start: its definition lists a tool name with a control character, whitespace, a comma, or a leading + or -.';
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definition-tool-controls-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function reasonOf(line: string): Promise<string> {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  writeFileSync(join(userAgentsDir, 'agent.md'), `---\nname: tester\ndescription: Test agent.\n${line}\n---\n\nBody.\n`);
  const result = await discoverDefinitions({
    projectRoot: base,
    projectAgentsDir: join(base, 'project'),
    userAgentsDir,
    projectTrusted: true,
  });
  assert.equal(
    result.definitions.find((d) => d.name === 'tester'),
    undefined,
    'invalid file was loaded',
  );
  assert.equal(result.warnings.length, 1);
  return result.warnings[0].reason;
}

// [label, JSON escape written to the file, the echo of `read<char>x`]
const ENTRIES: Array<[string, string, string]> = [
  ['NUL', '\\u0000', 'readx'],
  ['BEL', '\\u0007', 'readx'],
  ['ESC', '\\u001b', 'readx'],
  ['DEL', '\\u007f', 'readx'],
  ['NEL (C1)', '\\u0085', 'readx'],
  ['CSI (C1)', '\\u009b', 'readx'],
  ['U+2028', '\\u2028', 'read x'],
  ['U+2029', '\\u2029', 'read x'],
];

describe('definition tool names with control characters', () => {
  for (const key of ['tools', 'disallowedTools']) {
    for (const [label, jsonEscape, echo] of ENTRIES) {
      it(`rejects a ${key} entry holding ${label} in a flow list`, async () => {
        const reason = await reasonOf(`${key}: ["read${jsonEscape}x"]`);
        assert.doesNotMatch(reason, FORBIDDEN);
        assert.equal(reason, `invalid "${key}" entry "${echo}${ENTRY_SUFFIX}`);
      });
    }
    it(`rejects a ${key} entry holding a control character in a block list`, async () => {
      assert.equal(await reasonOf(`${key}:\n  - "read\\u0007x"`), `invalid "${key}" entry "readx${ENTRY_SUFFIX}`);
    });
    for (const entry of ['-read', '+read', '-*']) {
      it(`rejects a ${key} entry with a leading ${entry[0]}: ${entry}`, async () => {
        assert.equal(await reasonOf(`${key}: ["${entry}"]`), `invalid "${key}" entry "${entry}${ENTRY_SUFFIX}`);
      });
    }
  }
});

function definition(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: 'reviewer',
    description: 'Reviews code',
    systemPrompt: 'Review.',
    source: 'user',
    filePath: '/a/reviewer.md',
    ...overrides,
  };
}

function parent(overrides: Partial<ParentState> = {}): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools: ['read', 'grep'],
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: {},
    ...overrides,
  };
}

function input(overrides: Partial<ChildInvocationInput> = {}): ChildInvocationInput {
  return { definition: definition(), description: 'Review', parent: parent(), systemPromptFile: '/tmp/prompt.md', ...overrides };
}

function toolValues(args: string[]): string[] {
  return args.flatMap((arg, i) => (arg === '--tools' || arg === '--exclude-tools' ? [args[i + 1]] : []));
}

describe('child invocation tool names', () => {
  const refused: Array<[string, Partial<AgentDefinition>]> = [
    ['a disallowedTools entry holding BEL', { disallowedTools: ['read\u0007x'] }],
    ['a disallowedTools entry holding a C1 character', { disallowedTools: ['read\u0085x'] }],
    ['a disallowedTools entry holding DEL', { disallowedTools: ['read\u007fx'] }],
    ['a disallowedTools entry holding U+2028', { disallowedTools: ['read\u2028x'] }],
    ['a disallowedTools entry with a leading hyphen', { disallowedTools: ['-read'] }],
    ['a disallowedTools entry with a comma', { disallowedTools: ['read,bash'] }],
    ['a tools entry holding ESC', { tools: ['read\u001bx'] }],
    ['a tools entry with a leading plus', { tools: ['+read'] }],
  ];
  for (const [label, overrides] of refused) {
    it(`refuses ${label} before any argv is returned`, () => {
      assert.throws(
        () => buildChildInvocation(input({ definition: definition(overrides) })),
        (error: unknown) => error instanceof Error && error.message === CHILD_TOOL_NAME_ERROR,
      );
    });
  }

  it('keeps a main-session tool name with a control character out of --tools', () => {
    const { args } = buildChildInvocation(input({ parent: parent({ activeTools: ['read', 'read\u0007x', 'bad\u2028name'] }) }));
    for (const value of toolValues(args)) assert.doesNotMatch(value, FORBIDDEN);
    assert.ok(toolValues(args)[0].split(',').includes('read'));
  });

  it('passes plain names and patterns unchanged', () => {
    const { args } = buildChildInvocation(
      input({ definition: definition({ tools: ['re*', 'grep'], disallowedTools: ['bash', 'mcp__x__*'] }) }),
    );
    assert.deepEqual(toolValues(args)[0].split(',').slice(0, 2), ['read', 'grep']);
    assert.ok(toolValues(args)[1].startsWith('bash,mcp__x__*,'));
  });
});
