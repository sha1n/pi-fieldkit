import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import {
  type AgentDefinition,
  type CachedDefinitionFile,
  type DefinitionCache,
  type DefinitionWarning,
  type DiscoveryResult,
  discoverDefinitions,
} from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ChildInvocationInput, type ParentState } from '../../extensions/subagents/invocation.ts';

// A definition's `model` and `thinking` become the values of the child's `--model` and `--thinking`. The loader
// rejects a model with a leading "-". A thinking string Pi does not accept loads with a notice and the child gets
// no `--thinking`, so Pi picks the level itself, as it did when the value was passed and Pi ignored it. The
// invocation refuses a leading "-" again for every value it passes after `--provider`, `--model` and `--thinking`.

const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_REASON =
  'invalid "model": expected a model name of at most 256 characters without a leading "-", whitespace, or control characters';
const THINKING_REASON = `invalid "thinking": expected one of ${PI_THINKING_LEVELS.join(', ')}`;
const CHILD_ARGV_ERROR = 'The subagent cannot start: its model, provider or thinking level begins with "-".';

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definition-argv-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function discover(frontmatter: string[]): Promise<DiscoveryResult> {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  writeFileSync(join(userAgentsDir, 'agent.md'), `---\nname: tester\ndescription: Test agent.\n${frontmatter.join('\n')}\n---\n\nBody.\n`);
  return discoverDefinitions({ projectRoot: base, projectAgentsDir: join(base, 'project'), userAgentsDir, projectTrusted: true });
}

/** Every discovery reports `notices`, even though the exported type leaves it optional for earlier producers. */
function noticesOf(result: DiscoveryResult): DefinitionWarning[] {
  assert.ok(result.notices, 'discovery returned no notices');
  return result.notices;
}

function loaded(result: DiscoveryResult): AgentDefinition {
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.notices, []);
  const definition = result.definitions.find((d) => d.name === 'tester');
  assert.ok(definition, 'definition not loaded');
  return definition;
}

function rejectedReason(result: DiscoveryResult): string {
  assert.equal(
    result.definitions.find((d) => d.name === 'tester'),
    undefined,
    'invalid file was loaded',
  );
  assert.equal(result.warnings.length, 1);
  assert.deepEqual(result.notices, []);
  return result.warnings[0].reason;
}

describe('Pi thinking levels', () => {
  it('match the levels the installed Pi accepts for --thinking', () => {
    for (const level of PI_THINKING_LEVELS) assert.equal(parseArgs(['--thinking', level]).thinking, level);
    const diagnostics = parseArgs(['--thinking', 'not-a-level']).diagnostics.map((d) => d.message);
    assert.deepEqual(diagnostics, [`Invalid thinking level "not-a-level". Valid values: ${PI_THINKING_LEVELS.join(', ')}`]);
    for (const level of ['High', 'HIGH', ' high', 'high ']) assert.equal(parseArgs(['--thinking', level]).thinking, undefined, level);
  });
});

describe('definition thinking', () => {
  for (const level of PI_THINKING_LEVELS) {
    it(`accepts ${level}`, async () => {
      assert.equal(loaded(await discover([`thinking: ${level}`])).thinking, level);
    });
  }

  // Before definitions were checked, a string Pi does not accept was passed as `--thinking <value>`; Pi 1.8.0 warns
  // and leaves the level unset, so its own fallback applies (the model's setting, a model suffix, or the resumed
  // session's level). Passing no `--thinking` keeps that fallback; passing the parent's level would replace it.
  const unaccepted: Array<[string, string, string]> = [
    ['an uppercase level', 'thinking: High', 'High'],
    ['an all-caps level', 'thinking: HIGH', 'HIGH'],
    ['a level with a leading space', 'thinking: " high"', ' high'],
    ['a level with a trailing space', 'thinking: "high "', 'high '],
    ['a level with a leading hyphen', 'thinking: -high', '-high'],
    ['an option name', 'thinking: --approve', '--approve'],
    ['a quoted leading hyphen', 'thinking: "-x"', '-x'],
    ['an unknown level', 'thinking: ultra', 'ultra'],
    ['a level name Pi does not use', 'thinking: none', 'none'],
    ['a quoted number', 'thinking: "5"', '5'],
    ['a level with a control character', 'thinking: "high\\u0000"', 'high\u0000'],
    ['a level with a line separator', 'thinking: "high\\u2028"', 'high\u2028'],
  ];
  for (const [label, line, value] of unaccepted) {
    it(`loads a definition with ${label} with a notice and passes no --thinking`, async () => {
      const result = await discover([line, 'model: anthropic/claude-opus-4']);
      assert.deepEqual(result.warnings, [], 'a definition that loads is not reported as an invalid file');
      assert.deepEqual(
        noticesOf(result).map((w) => w.reason),
        [THINKING_REASON],
      );
      assert.ok(noticesOf(result)[0].file.endsWith('agent.md'));
      const agent = result.definitions.find((d) => d.name === 'tester');
      assert.ok(agent, 'definition not loaded');
      assert.equal(agent.thinking, undefined);
      assert.equal(agent.model, 'anthropic/claude-opus-4');
      const { args } = buildChildInvocation(input({ definition: agent, parent: parent({ thinkingLevel: 'low' }) }));
      assert.equal(args.includes('--thinking'), false, `--thinking passed: ${JSON.stringify(args)}`);
      assert.equal(args.includes('low'), false, 'the parent level replaced Pi fallback');
      // A value such as `--approve` may also be a flag the invocation adds on its own; only an extra occurrence over
      // a definition that never had the field means the value reached argv.
      const control = buildChildInvocation(input({ definition: definition({}), parent: parent({ thinkingLevel: 'low' }) })).args;
      const count = (list: string[]) => list.filter((arg) => arg === value).length;
      assert.equal(count(args), count(control));
    });
  }

  it('passes the parent level when the field is absent', async () => {
    const result = await discover(['model: anthropic/claude-opus-4']);
    const { args } = buildChildInvocation(input({ definition: loaded(result), parent: parent({ thinkingLevel: 'low' }) }));
    assert.deepEqual(
      args.flatMap((arg, i) => (arg === '--thinking' ? [args[i + 1]] : [])),
      ['low'],
    );
  });

  it('passes an accepted level from the file', async () => {
    const result = await discover(['thinking: high']);
    const { args } = buildChildInvocation(input({ definition: loaded(result), parent: parent({ thinkingLevel: 'low' }) }));
    assert.deepEqual(
      args.flatMap((arg, i) => (arg === '--thinking' ? [args[i + 1]] : [])),
      ['high'],
    );
  });

  // Unchanged from before definitions were checked: a value that is not a non-empty string rejects the definition.
  const notStrings: Array<[string, string]> = [
    ['a number', 'thinking: 5'],
    ['a boolean', 'thinking: true'],
    ['a list', 'thinking: [high]'],
    ['an empty value', 'thinking:'],
    ['an empty quoted value', 'thinking: ""'],
  ];
  for (const [label, line] of notStrings) {
    it(`rejects ${label} with the reason it had before`, async () => {
      assert.equal(rejectedReason(await discover([line])), 'invalid "thinking": expected a string');
    });
  }

  it('repeats the thinking notice and passes no --thinking when the definition comes from the cache', async () => {
    const base = join(root, String(counter++));
    const userAgentsDir = join(base, 'user');
    mkdirSync(userAgentsDir, { recursive: true });
    writeFileSync(join(userAgentsDir, 'agent.md'), '---\nname: tester\ndescription: Test agent.\nthinking: ultra\n---\n\nBody.\n');
    const cache = new Map();
    const options = { projectRoot: base, projectAgentsDir: join(base, 'project'), userAgentsDir, projectTrusted: true, cache };
    for (const round of ['first', 'cached']) {
      const result = await discoverDefinitions(options);
      assert.deepEqual(result.warnings, [], round);
      assert.deepEqual(
        noticesOf(result).map((w) => w.reason),
        [THINKING_REASON],
        round,
      );
      const definition = result.definitions.find((d) => d.name === 'tester');
      assert.ok(definition, `${round}: definition not loaded`);
      assert.equal(definition.thinking, undefined, round);
      const { args } = buildChildInvocation(input({ definition, parent: parent({ thinkingLevel: 'low' }) }));
      assert.equal(args.includes('--thinking'), false, round);
    }
    assert.equal(cache.size, 1);
  });

  it('still rejects a definition with an invalid thinking value for another field', async () => {
    const result = await discover(['thinking: ultra', 'model: -x']);
    assert.equal(
      result.definitions.find((d) => d.name === 'tester'),
      undefined,
    );
    assert.ok(result.warnings.some((w) => w.reason === MODEL_REASON));
    assert.deepEqual(result.notices, []);
  });
});

describe('discovery results from earlier producers', () => {
  it('typecheck without notices', () => {
    // A producer or mock written before notices existed; `npm run typecheck` fails if the field is required.
    const legacy: DiscoveryResult = { definitions: [], warnings: [] };
    assert.equal(legacy.notices, undefined);
  });
});

// A cache filled by an earlier version holds entries without the notices of a definition that loaded.
describe('definition cache entries without notices', () => {
  const stale: Array<[string, CachedDefinitionFile['parsed']]> = [
    ['a stale definition', { name: 'tester', description: 'Stale.', systemPrompt: 'Stale.', source: 'user' }],
    ['a stale rejection', 'stale reason'],
  ];
  for (const [label, parsed] of stale) {
    it(`re-reads a file whose entry holds ${label} and no notices`, async () => {
      const base = join(root, String(counter++));
      const userAgentsDir = join(base, 'user');
      mkdirSync(userAgentsDir, { recursive: true });
      const file = join(userAgentsDir, 'agent.md');
      writeFileSync(file, '---\nname: tester\ndescription: Fresh.\nthinking: ultra\n---\n\nBody.\n');
      const cache: DefinitionCache = new Map();
      const options = { projectRoot: base, projectAgentsDir: join(base, 'project'), userAgentsDir, projectTrusted: true, cache };
      await discoverDefinitions(options);
      const entry = cache.get(file);
      assert.ok(entry, 'no cache entry');
      // The shape callers wrote before notices existed; it must still typecheck.
      const legacy: CachedDefinitionFile = { identity: entry.identity, parsed };
      cache.set(file, legacy);

      for (const round of ['old entry', 'refreshed entry']) {
        const result = await discoverDefinitions(options);
        assert.deepEqual(result.warnings, [], round);
        assert.deepEqual(
          noticesOf(result).map((w) => w.reason),
          [THINKING_REASON],
          round,
        );
        const definition = result.definitions.find((d) => d.name === 'tester');
        assert.ok(definition, `${round}: definition not loaded`);
        assert.equal(definition.description, 'Fresh.', round);
      }
    });
  }
});

describe('definition model', () => {
  const accepted: Array<[string, string, string]> = [
    ['inherit', 'model: inherit', 'inherit'],
    ['a provider and id', 'model: anthropic/claude-opus-4', 'anthropic/claude-opus-4'],
    ['a thinking suffix', 'model: openai/gpt-5:high', 'openai/gpt-5:high'],
    ['inner and trailing hyphens', 'model: my-provider/model-', 'my-provider/model-'],
    ['256 characters', `model: ${'m'.repeat(256)}`, 'm'.repeat(256)],
    // Only U+002D starts an option for Pi's and Node's argument parsers, so a leading Unicode dash is a plain value.
    ['a leading Unicode minus sign', 'model: "\\u2212x"', '\u2212x'],
    ['a leading Unicode hyphen', 'model: "\\u2010x"', '\u2010x'],
  ];
  for (const [label, line, model] of accepted) {
    it(`accepts ${label}`, async () => {
      assert.equal(loaded(await discover([line])).model, model);
    });
  }

  const rejected: Array<[string, string]> = [
    ['a leading hyphen', 'model: -x'],
    ['an option name', 'model: --approve'],
    ['a quoted leading hyphen', 'model: "-x"'],
    ['a single-quoted leading hyphen', "model: '-x'"],
    ['whitespace before a hyphen', 'model: " -x"'],
    ['a tab before a hyphen', 'model: "\\t-x"'],
    ['a line separator before a hyphen', 'model: "\\u2028-x"'],
    ['inner whitespace', 'model: "a b"'],
    ['a trailing space', 'model: "a "'],
    ['a C0 control character', 'model: "a\\u0007b"'],
    ['an escape sequence', 'model: "a\\u001b[31mb"'],
    ['DEL', 'model: "a\\u007fb"'],
    ['a C1 control character', 'model: "a\\u0085b"'],
    ['257 characters', `model: ${'m'.repeat(257)}`],
  ];
  for (const [label, line] of rejected) {
    it(`rejects ${label} with a fixed reason`, async () => {
      assert.equal(rejectedReason(await discover([line])), MODEL_REASON);
    });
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
    activeTools: ['read'],
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: {},
    ...overrides,
  };
}

function input(overrides: Partial<ChildInvocationInput> = {}): ChildInvocationInput {
  return { definition: definition(), description: 'Review', parent: parent(), systemPromptFile: '/tmp/prompt.md', ...overrides };
}

describe('child invocation option values', () => {
  const refused: Array<[string, Partial<ChildInvocationInput>]> = [
    ['a definition model', { definition: definition({ model: '-x' }) }],
    ['a definition thinking level', { definition: definition({ thinking: '-high' }) }],
    ['the session model a definition inherits', { definition: definition({ model: 'inherit' }), parent: parent({ model: '--approve' }) }],
    ['the session model with no definition model', { parent: parent({ model: '-x/y' }) }],
    ['the session thinking level', { parent: parent({ thinkingLevel: '-x' }) }],
    ['a requested model with its provider', { modelOverride: '-x', modelProvider: 'anthropic' }],
    ['a requested provider', { modelOverride: 'claude-opus-4', modelProvider: '-p' }],
    ['a requested model without a provider', { modelOverride: '--approve' }],
  ];
  for (const [label, overrides] of refused) {
    it(`refuses a leading hyphen in ${label} before any argv is returned`, () => {
      assert.throws(
        () => buildChildInvocation(input(overrides)),
        (error: unknown) => error instanceof Error && error.message === CHILD_ARGV_ERROR,
      );
    });
  }

  it('passes valid values unchanged', () => {
    const { args } = buildChildInvocation(input({ definition: definition({ model: 'a-b/c-d', thinking: 'xhigh' }) }));
    assert.deepEqual(args.slice(0, 6), ['--mode', 'rpc', '--model', 'a-b/c-d', '--thinking', 'xhigh']);
  });
});
