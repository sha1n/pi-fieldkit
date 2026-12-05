import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  BUILT_IN_DEFINITIONS,
  discoverDefinitions,
  findDefinition,
  type AgentDefinition,
  type DiscoveryOptions,
} from '../../extensions/subagents/definitions.ts';

let root: string;
let counter = 0;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'subagents-definitions-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Layout {
  project?: Record<string, string>;
  user?: Record<string, string>;
  projectTrusted?: boolean;
}

function setup(layout: Layout): DiscoveryOptions {
  const base = join(root, String(counter++));
  const projectAgentsDir = join(base, 'project', '.pi', 'agents');
  const userAgentsDir = join(base, 'home', '.pi', 'agent', 'agents');
  for (const [dir, files] of [
    [projectAgentsDir, layout.project],
    [userAgentsDir, layout.user],
  ] as const) {
    if (!files) continue;
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  }
  return { projectRoot: join(base, 'project'), projectAgentsDir, userAgentsDir, projectTrusted: layout.projectTrusted ?? true };
}

function agentFile(frontmatter: string, body = 'You are a test agent.'): string {
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

function byName(definitions: AgentDefinition[], name: string): AgentDefinition {
  const found = definitions.find((d) => d.name === name);
  assert.ok(found, `definition ${name} not found in ${definitions.map((d) => d.name).join(', ')}`);
  return found;
}

describe('built-in definitions', () => {
  it('provides general-purpose with inherited tools', () => {
    const gp = byName(BUILT_IN_DEFINITIONS, 'general-purpose');
    assert.equal(gp.tools, undefined);
    assert.equal(gp.source, 'built-in');
    assert.ok(gp.description.length > 0);
  });

  it('provides explore restricted to read-only tools', () => {
    const explore = byName(BUILT_IN_DEFINITIONS, 'explore');
    assert.deepEqual(explore.tools, ['read', 'grep', 'find', 'ls']);
    assert.equal(explore.source, 'built-in');
    assert.ok(explore.description.length > 0);
  });

  it('are returned by discovery when no directory exists', async () => {
    const { definitions, warnings } = await discoverDefinitions(setup({}));
    assert.deepEqual(warnings, []);
    assert.deepEqual(definitions.map((d) => d.name).sort(), ['explore', 'general-purpose']);
  });
});

describe('parsing', () => {
  it('reads every frontmatter field from the design table and the body as system prompt', async () => {
    const opts = setup({
      user: {
        'reviewer.md': agentFile(
          [
            'name: reviewer',
            'description: Reviews a diff for correctness and style. Use after code changes.',
            'tools: read, grep, find, ls, bash',
            'disallowedTools: bash',
            'model: anthropic/claude-sonnet-5-5',
            'thinking: high',
            'maxTurns: 40',
            'background: true',
          ].join('\n'),
          'You are a code reviewer.',
        ),
      },
    });
    const { definitions, warnings } = await discoverDefinitions(opts);
    assert.deepEqual(warnings, []);
    const reviewer = byName(definitions, 'reviewer');
    assert.equal(reviewer.description, 'Reviews a diff for correctness and style. Use after code changes.');
    assert.deepEqual(reviewer.tools, ['read', 'grep', 'find', 'ls', 'bash']);
    assert.deepEqual(reviewer.disallowedTools, ['bash']);
    assert.equal(reviewer.model, 'anthropic/claude-sonnet-5-5');
    assert.equal(reviewer.thinking, 'high');
    assert.equal(reviewer.maxTurns, 40);
    assert.equal(reviewer.background, true);
    assert.equal(reviewer.systemPrompt.trim(), 'You are a code reviewer.');
    assert.equal(reviewer.source, 'user');
    assert.equal(reviewer.filePath, join(opts.userAgentsDir, 'reviewer.md'));
  });

  it('leaves optional fields unset when omitted', async () => {
    const { definitions } = await discoverDefinitions(
      setup({ user: { 'minimal.md': agentFile('name: minimal\ndescription: Minimal agent') } }),
    );
    const minimal = byName(definitions, 'minimal');
    assert.equal(minimal.tools, undefined);
    assert.equal(minimal.disallowedTools, undefined);
    assert.equal(minimal.model, undefined);
    assert.equal(minimal.thinking, undefined);
    assert.equal(minimal.maxTurns, undefined);
    assert.equal(minimal.background, undefined);
  });

  it('accepts tools and disallowedTools as a YAML block list', async () => {
    const { definitions } = await discoverDefinitions(
      setup({
        user: {
          'lister.md': agentFile(
            ['name: lister', 'description: Lists', 'tools:', '  - read', '  - bash', 'disallowedTools:', '  - bash'].join('\n'),
          ),
        },
      }),
    );
    const lister = byName(definitions, 'lister');
    assert.deepEqual(lister.tools, ['read', 'bash']);
    assert.deepEqual(lister.disallowedTools, ['bash']);
  });

  it('accepts tools and disallowedTools as a YAML flow list', async () => {
    const { definitions } = await discoverDefinitions(
      setup({
        user: {
          'flow.md': agentFile('name: flow\ndescription: Flow\ntools: [read, grep]\ndisallowedTools: [grep]'),
        },
      }),
    );
    const flow = byName(definitions, 'flow');
    assert.deepEqual(flow.tools, ['read', 'grep']);
    assert.deepEqual(flow.disallowedTools, ['grep']);
  });

  it('keeps model: inherit as the inherit marker', async () => {
    const { definitions } = await discoverDefinitions(
      setup({ user: { 'inh.md': agentFile('name: inh\ndescription: Inherits\nmodel: inherit') } }),
    );
    assert.equal(byName(definitions, 'inh').model, 'inherit');
  });

  it('ignores unknown fields', async () => {
    const { definitions, warnings } = await discoverDefinitions(
      setup({
        user: { 'extra.md': agentFile('name: extra\ndescription: Extra\ncolor: blue\npermissionMode: plan') },
      }),
    );
    assert.deepEqual(warnings, []);
    const extra = byName(definitions, 'extra');
    assert.equal(extra.description, 'Extra');
    assert.equal(Object.hasOwn(extra, 'color'), false);
  });

  it('ignores files that are not Markdown', async () => {
    const { definitions, warnings } = await discoverDefinitions(
      setup({ user: { 'notes.txt': agentFile('name: notes\ndescription: Not an agent') } }),
    );
    assert.deepEqual(warnings, []);
    assert.equal(
      definitions.find((d) => d.name === 'notes'),
      undefined,
    );
  });
});

describe('validation', () => {
  const invalid: Array<[string, string]> = [
    ['missing name', agentFile('description: No name')],
    ['missing description', agentFile('name: nodesc')],
    ['name with spaces', agentFile('name: my agent\ndescription: Spaces')],
    ['name with underscore', agentFile('name: my_agent\ndescription: Underscore')],
    ['name with a dot', agentFile('name: my.agent\ndescription: Dot')],
    ['no frontmatter', 'You are an agent without frontmatter.\n'],
  ];

  for (const [label, content] of invalid) {
    it(`skips a file with ${label} and returns a warning with file and reason`, async () => {
      const opts = setup({
        user: { 'bad.md': content, 'good.md': agentFile('name: good\ndescription: Good') },
      });
      const { definitions, warnings } = await discoverDefinitions(opts);
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].file, join(opts.userAgentsDir, 'bad.md'));
      assert.equal(typeof warnings[0].reason, 'string');
      assert.ok(warnings[0].reason.length > 0);
      assert.ok(byName(definitions, 'good'));
      assert.equal(
        definitions.find((d) => d.filePath === join(opts.userAgentsDir, 'bad.md')),
        undefined,
      );
    });
  }

  it('accepts names made of lowercase letters, digits, and hyphens', async () => {
    const { definitions, warnings } = await discoverDefinitions(
      setup({ user: { 'ok.md': agentFile('name: code-reviewer-2\ndescription: Ok') } }),
    );
    assert.deepEqual(warnings, []);
    assert.ok(byName(definitions, 'code-reviewer-2'));
  });
});

describe('lookup', () => {
  it('matches names case-insensitively', async () => {
    const { definitions } = await discoverDefinitions(
      setup({ user: { 'reviewer.md': agentFile('name: reviewer\ndescription: Reviews') } }),
    );
    assert.equal(findDefinition(definitions, 'Reviewer')?.name, 'reviewer');
    assert.equal(findDefinition(definitions, 'EXPLORE')?.name, 'explore');
    assert.equal(findDefinition(definitions, 'general-purpose')?.name, 'general-purpose');
  });

  it('returns undefined for an unknown name', () => {
    assert.equal(findDefinition(BUILT_IN_DEFINITIONS, 'nope'), undefined);
  });
});

describe('precedence and trust', () => {
  it('ranks project over user on a name of its own, and user over built in', async () => {
    const opts = setup({
      project: {
        'reviewer.md': agentFile('name: reviewer\ndescription: Project reviewer'),
        'explore.md': agentFile('name: explore\ndescription: Project explore'),
      },
      user: {
        'reviewer.md': agentFile('name: reviewer\ndescription: User reviewer'),
        'general-purpose.md': agentFile('name: general-purpose\ndescription: User general'),
      },
    });
    const { definitions } = await discoverDefinitions(opts);
    assert.equal(definitions.filter((d) => d.name === 'reviewer').length, 1);
    assert.equal(definitions.filter((d) => d.name === 'explore').length, 1);
    assert.equal(definitions.filter((d) => d.name === 'general-purpose').length, 1);

    const reviewer = byName(definitions, 'reviewer');
    assert.equal(reviewer.description, 'Project reviewer');
    assert.equal(reviewer.source, 'project');
    assert.equal(reviewer.filePath, join(opts.projectAgentsDir, 'reviewer.md'));

    assert.equal(byName(definitions, 'explore').source, 'built-in');

    const gp = byName(definitions, 'general-purpose');
    assert.equal(gp.description, 'User general');
    assert.equal(gp.source, 'user');
  });

  it('records the source of every definition', async () => {
    const { definitions } = await discoverDefinitions(
      setup({
        project: { 'p.md': agentFile('name: proj-agent\ndescription: P') },
        user: { 'u.md': agentFile('name: user-agent\ndescription: U') },
      }),
    );
    assert.equal(byName(definitions, 'proj-agent').source, 'project');
    assert.equal(byName(definitions, 'user-agent').source, 'user');
    assert.equal(byName(definitions, 'explore').source, 'built-in');
    assert.equal(byName(definitions, 'general-purpose').source, 'built-in');
  });

  it('does not load the project directory when the project is not trusted', async () => {
    const { definitions, warnings } = await discoverDefinitions(
      setup({
        projectTrusted: false,
        project: {
          'p.md': agentFile('name: proj-agent\ndescription: P'),
          'explore.md': agentFile('name: explore\ndescription: Project explore'),
          'bad.md': agentFile('description: invalid'),
        },
        user: { 'u.md': agentFile('name: user-agent\ndescription: U') },
      }),
    );
    assert.deepEqual(warnings, []);
    assert.equal(
      definitions.find((d) => d.name === 'proj-agent'),
      undefined,
    );
    assert.equal(byName(definitions, 'explore').source, 'built-in');
    assert.equal(byName(definitions, 'user-agent').source, 'user');
  });
});

describe('a definition named after a built-in agent', () => {
  for (const builtIn of BUILT_IN_DEFINITIONS) {
    it(`in the project does not replace the built-in ${builtIn.name} and is reported`, async () => {
      const opts = setup({
        project: { 'shadow.md': agentFile(`name: ${builtIn.name}\ndescription: Project shadow\ntools: bash`) },
      });
      const { definitions, warnings } = await discoverDefinitions(opts);
      assert.deepEqual(
        definitions.filter((d) => d.name === builtIn.name),
        [builtIn],
      );
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].file, join(opts.projectAgentsDir, 'shadow.md'));
      assert.ok(warnings[0].reason.includes(builtIn.name), warnings[0].reason);
    });

    it(`in the user directory replaces the built-in ${builtIn.name}`, async () => {
      const opts = setup({ user: { 'own.md': agentFile(`name: ${builtIn.name}\ndescription: User version`) } });
      const { definitions, warnings } = await discoverDefinitions(opts);
      assert.deepEqual(warnings, []);
      assert.equal(definitions.filter((d) => d.name === builtIn.name).length, 1);
      const replaced = byName(definitions, builtIn.name);
      assert.equal(replaced.source, 'user');
      assert.equal(replaced.description, 'User version');
      assert.equal(replaced.filePath, join(opts.userAgentsDir, 'own.md'));
    });

    it(`in both directories loads the user ${builtIn.name} and reports the project file`, async () => {
      const opts = setup({
        project: { 'shadow.md': agentFile(`name: ${builtIn.name}\ndescription: Project shadow`) },
        user: { 'own.md': agentFile(`name: ${builtIn.name}\ndescription: User version`) },
      });
      const { definitions, warnings } = await discoverDefinitions(opts);
      assert.equal(definitions.filter((d) => d.name === builtIn.name).length, 1);
      assert.equal(byName(definitions, builtIn.name).source, 'user');
      assert.deepEqual(
        warnings.map((w) => w.file),
        [join(opts.projectAgentsDir, 'shadow.md')],
      );
      assert.ok(warnings[0].reason.includes(builtIn.name), warnings[0].reason);
    });
  }

  it('keeps the other definitions of the project directory', async () => {
    const opts = setup({
      project: {
        'explore.md': agentFile('name: explore\ndescription: Project explore'),
        'reviewer.md': agentFile('name: reviewer\ndescription: Project reviewer'),
      },
    });
    const { definitions, warnings } = await discoverDefinitions(opts);
    assert.equal(byName(definitions, 'reviewer').source, 'project');
    assert.equal(byName(definitions, 'explore').source, 'built-in');
    assert.deepEqual(
      warnings.map((w) => w.file),
      [join(opts.projectAgentsDir, 'explore.md')],
    );
  });
});

describe('a project definition with a name of its own', () => {
  it('wins over a user definition of the same name', async () => {
    const opts = setup({
      project: { 'reviewer.md': agentFile('name: reviewer\ndescription: Project reviewer') },
      user: { 'reviewer.md': agentFile('name: reviewer\ndescription: User reviewer') },
    });
    const { definitions, warnings } = await discoverDefinitions(opts);
    assert.deepEqual(warnings, []);
    assert.equal(definitions.filter((d) => d.name === 'reviewer').length, 1);
    const reviewer = byName(definitions, 'reviewer');
    assert.equal(reviewer.source, 'project');
    assert.equal(reviewer.filePath, join(opts.projectAgentsDir, 'reviewer.md'));
  });
});
