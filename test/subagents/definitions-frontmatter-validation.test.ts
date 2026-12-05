import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  BUILT_IN_DEFINITIONS,
  discoverDefinitions,
  type AgentDefinition,
  type DiscoveryResult,
} from '../../extensions/subagents/definitions.ts';

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definitions-frontmatter-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Discovers one user agent file named `agent.md` with the given frontmatter lines. */
async function discover(frontmatter: string[], body = 'You are a test agent.'): Promise<DiscoveryResult> {
  const base = join(root, String(counter++));
  const userAgentsDir = join(base, 'user');
  mkdirSync(userAgentsDir, { recursive: true });
  writeFileSync(join(userAgentsDir, 'agent.md'), `---\n${frontmatter.join('\n')}\n---\n\n${body}\n`);
  return discoverDefinitions({ projectRoot: base, projectAgentsDir: join(base, 'project'), userAgentsDir, projectTrusted: true });
}

function loaded(result: DiscoveryResult, name = 'tester'): AgentDefinition {
  assert.deepEqual(result.warnings, []);
  const definition = result.definitions.find((d) => d.name === name);
  assert.ok(definition, `definition ${name} not loaded`);
  return definition;
}

function rejected(result: DiscoveryResult): string {
  assert.equal(
    result.definitions.find((d) => d.name === 'tester'),
    undefined,
    'invalid file was loaded',
  );
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].file.endsWith('agent.md'));
  return result.warnings[0].reason;
}

describe('frontmatter YAML', () => {
  it('accepts a literal block scalar description', async () => {
    const d = loaded(await discover(['name: tester', 'description: |', '  Line one.', '  Line two.', 'tools: read']));
    assert.equal(d.description.trimEnd(), 'Line one.\nLine two.');
    assert.deepEqual(d.tools, ['read']);
  });

  it('accepts a folded block scalar description', async () => {
    const d = loaded(await discover(['name: tester', 'description: >', '  Reviews diffs', '  for style.', 'model: inherit']));
    assert.equal(d.description.trimEnd(), 'Reviews diffs for style.');
    assert.equal(d.model, 'inherit');
  });

  it('ignores an unknown key with a nested mapping', async () => {
    const d = loaded(
      await discover([
        'name: tester',
        'metadata:',
        '  owner: platform',
        '  labels:',
        '    - a',
        '    - b',
        'description: Test agent.',
        'maxTurns: 5',
      ]),
    );
    assert.equal(d.description, 'Test agent.');
    assert.equal(d.maxTurns, 5);
  });

  it('ignores an unknown key whose value is a nested list of mappings', async () => {
    const d = loaded(await discover(['name: tester', 'hooks:', '  - event: start', '    run: echo', 'description: Test agent.']));
    assert.equal(d.description, 'Test agent.');
  });

  for (const [label, line] of [
    ['an unterminated double-quoted scalar', 'description: "Unterminated'],
    ['an unterminated single-quoted scalar', "description: 'Unterminated"],
    ['a quoted scalar followed by extra text', 'description: "Quoted" trailing'],
  ] as const) {
    it(`rejects ${label} as an invalid file`, async () => {
      rejected(await discover(['name: tester', line]));
    });
  }

  it('rejects a malformed quoted scalar in a list item', async () => {
    rejected(await discover(['name: tester', 'description: Test agent.', 'tools:', '  - "read', '  - grep']));
  });
});

describe('maxTurns validation', () => {
  for (const value of ['0', '-3', '1.5', '"5"', '1'.repeat(400), '.inf']) {
    it(`rejects maxTurns: ${value.length > 20 ? `${value.slice(0, 8)}… (${value.length} digits)` : value}`, async () => {
      const reason = rejected(await discover(['name: tester', 'description: Test agent.', `maxTurns: ${value}`]));
      assert.match(reason, /maxTurns/);
    });
  }

  it('accepts a positive integer', async () => {
    assert.equal(loaded(await discover(['name: tester', 'description: Test agent.', 'maxTurns: 12'])).maxTurns, 12);
  });
});

describe('background: omitted versus explicit false', () => {
  it('leaves background undefined when the field is omitted', async () => {
    const d = loaded(await discover(['name: tester', 'description: Test agent.']));
    assert.equal(d.background, undefined);
  });

  it('keeps an explicit false', async () => {
    assert.equal(loaded(await discover(['name: tester', 'description: Test agent.', 'background: false'])).background, false);
  });

  it('keeps an explicit true', async () => {
    assert.equal(loaded(await discover(['name: tester', 'description: Test agent.', 'background: true'])).background, true);
  });

  it('built-in definitions do not set background, so the settings default applies', () => {
    for (const definition of BUILT_IN_DEFINITIONS) assert.equal(definition.background, undefined, definition.name);
  });
});
