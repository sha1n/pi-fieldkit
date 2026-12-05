import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import {
  EXCLUDED_TOOLS,
  SUBAGENT_ADDENDUM,
  SUBAGENT_DEPTH_ENV,
  buildChildInvocation,
  buildSystemPrompt,
  computeToolSet,
  resolvePiExecutable,
  subagentSessionDir,
  type ChildInvocationInput,
  type ParentState,
} from '../../extensions/subagents/invocation.ts';
import { excludedOf, MCP_SENTINEL, toolEntriesOf, withoutSentinel } from './fixtures/child-tool-args.ts';

describe('resolvePiExecutable', () => {
  it('runs the current script with the current runtime when argv[1] exists', () => {
    const result = resolvePiExecutable({
      execPath: '/usr/local/bin/node',
      argv1: '/opt/pi/dist/cli.js',
      exists: (p) => p === '/opt/pi/dist/cli.js',
    });
    assert.deepEqual(result, { command: '/usr/local/bin/node', args: ['/opt/pi/dist/cli.js'] });
  });

  it('runs the executable itself for a compiled pi binary', () => {
    const result = resolvePiExecutable({
      execPath: '/usr/local/bin/pi',
      argv1: '/$bunfs/root/pi',
      exists: () => true,
    });
    assert.deepEqual(result, { command: '/usr/local/bin/pi', args: [] });
  });

  it('runs the executable itself when argv[1] is missing and the runtime is not generic', () => {
    const result = resolvePiExecutable({ execPath: '/usr/local/bin/pi', argv1: undefined, exists: () => false });
    assert.deepEqual(result, { command: '/usr/local/bin/pi', args: [] });
  });

  it('falls back to pi on PATH when argv[1] does not exist and the runtime is node', () => {
    const result = resolvePiExecutable({
      execPath: '/usr/local/bin/node',
      argv1: '/gone/cli.js',
      exists: () => false,
    });
    assert.deepEqual(result, { command: 'pi', args: [] });
  });

  it('falls back to pi on PATH when the runtime is bun and there is no script', () => {
    const result = resolvePiExecutable({ execPath: '/home/u/.bun/bin/bun', argv1: undefined, exists: () => false });
    assert.deepEqual(result, { command: 'pi', args: [] });
  });
});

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

const sessionFile = '/home/u/.pi/agent/sessions/--work--/2025-01-01T00-00-00-000Z_0198c0de-1a2b-7c3d-8e4f-0123456789ab.jsonl';

function parent(overrides: Partial<ParentState> = {}): ParentState {
  return {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools: ['read', 'bash', 'edit', 'write', 'Agent', 'SendMessage', 'TaskStop'],
    sessionFile,
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
    ...overrides,
  };
}

function input(overrides: Partial<ChildInvocationInput> = {}): ChildInvocationInput {
  return {
    definition: definition(),
    description: 'Review the diff',
    parent: parent(),
    systemPromptFile: '/tmp/prompt-abc.md',
    ...overrides,
  };
}

function values(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === flag) out.push(args[i + 1]);
  return out;
}

function value(args: string[], flag: string): string | undefined {
  const all = values(args, flag);
  assert.ok(all.length <= 1, `${flag} appears ${all.length} times`);
  return all[0];
}

describe('computeToolSet', () => {
  it('uses the definition tools when present', () => {
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'grep'] }), ['bash', 'read', 'grep', 'edit']), ['read', 'grep']);
  });

  it('uses the parent active tools when the definition has none', () => {
    assert.deepEqual(computeToolSet(definition(), ['read', 'bash', 'edit']), ['read', 'bash', 'edit']);
  });

  it('removes disallowedTools', () => {
    assert.deepEqual(computeToolSet(definition({ disallowedTools: ['bash'] }), ['read', 'bash', 'edit']), ['read', 'edit']);
  });

  it('always removes Agent, SendMessage, and TaskStop', () => {
    assert.deepEqual([...EXCLUDED_TOOLS].sort(), ['Agent', 'SendMessage', 'TaskStop']);
    assert.deepEqual(computeToolSet(definition(), ['read', 'Agent', 'SendMessage', 'TaskStop']), ['read']);
    assert.deepEqual(computeToolSet(definition({ tools: ['read', 'Agent'] }), ['read', 'Agent']), ['read']);
  });
});

describe('subagentSessionDir', () => {
  it('is <directory of the main session file>/<main session id>/subagents', () => {
    assert.equal(
      subagentSessionDir(sessionFile),
      join('/home/u/.pi/agent/sessions/--work--', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents'),
    );
  });
});

describe('buildSystemPrompt', () => {
  it('is the agent body followed by the subagent addendum', () => {
    const text = buildSystemPrompt(definition({ systemPrompt: 'You are a code reviewer.' }));
    assert.ok(text.startsWith('You are a code reviewer.'));
    assert.ok(text.includes(SUBAGENT_ADDENDUM));
    assert.ok(text.indexOf(SUBAGENT_ADDENDUM) > text.indexOf('You are a code reviewer.'));
  });

  it('still carries the addendum when the body is empty', () => {
    assert.ok(buildSystemPrompt(definition({ systemPrompt: '' })).includes(SUBAGENT_ADDENDUM));
  });

  it('addendum states the agent is a subagent, cannot ask questions, and only its final message is returned', () => {
    assert.match(SUBAGENT_ADDENDUM, /subagent/i);
    assert.match(SUBAGENT_ADDENDUM, /cannot ask the user/i);
    assert.match(SUBAGENT_ADDENDUM, /final message/i);
  });
});

describe('buildChildInvocation', () => {
  it('runs in RPC mode', () => {
    assert.equal(value(buildChildInvocation(input()).args, '--mode'), 'rpc');
  });

  describe('--model', () => {
    it('uses the call override first', () => {
      const { args } = buildChildInvocation(
        input({ modelOverride: 'openai/gpt-5', definition: definition({ model: 'anthropic/claude-haiku' }) }),
      );
      assert.equal(value(args, '--model'), 'openai/gpt-5');
    });

    it('uses the definition model when there is no override', () => {
      const { args } = buildChildInvocation(input({ definition: definition({ model: 'anthropic/claude-haiku' }) }));
      assert.equal(value(args, '--model'), 'anthropic/claude-haiku');
    });

    it('uses the parent model when the definition has none', () => {
      assert.equal(value(buildChildInvocation(input()).args, '--model'), 'anthropic/claude-opus-4');
    });

    it('uses the parent model when the definition says inherit', () => {
      const { args } = buildChildInvocation(input({ definition: definition({ model: 'inherit' }) }));
      assert.equal(value(args, '--model'), 'anthropic/claude-opus-4');
    });

    it('omits --model when nothing provides one', () => {
      const { args } = buildChildInvocation(input({ parent: parent({ model: undefined }) }));
      assert.equal(args.includes('--model'), false);
    });
  });

  // Pi's CLI reads `--model p/x/y` as provider `p/x` when that provider exists; `--provider` pins the split.
  describe('--provider', () => {
    it('constrains a call override with its resolved provider, keeping the qualified id in --model', () => {
      const { args } = buildChildInvocation(
        input({ modelOverride: 'p/x/y', modelProvider: 'p', definition: definition({ model: 'anthropic/claude-haiku' }) }),
      );
      assert.deepEqual(values(args, '--provider'), ['p']);
      assert.deepEqual(values(args, '--model'), ['p/x/y']);
    });

    it('keeps a repeated provider prefix in --model', () => {
      const { args } = buildChildInvocation(input({ modelOverride: 'or/or/free', modelProvider: 'or' }));
      assert.deepEqual(values(args, '--provider'), ['or']);
      assert.deepEqual(values(args, '--model'), ['or/or/free']);
    });

    it('passes only --model for a call override without a stored provider', () => {
      const { args } = buildChildInvocation(input({ modelOverride: 'openai/gpt-5' }));
      assert.equal(args.includes('--provider'), false);
      assert.deepEqual(values(args, '--model'), ['openai/gpt-5']);
    });

    it('passes only --model for a definition model and for the inherited session model', () => {
      const fromDefinition = buildChildInvocation(input({ definition: definition({ model: 'anthropic/claude-haiku' }) })).args;
      assert.equal(fromDefinition.includes('--provider'), false);
      assert.deepEqual(values(fromDefinition, '--model'), ['anthropic/claude-haiku']);
      const inherited = buildChildInvocation(input()).args;
      assert.equal(inherited.includes('--provider'), false);
      assert.deepEqual(values(inherited, '--model'), ['anthropic/claude-opus-4']);
    });
  });

  describe('--thinking', () => {
    it('uses the definition level first', () => {
      const { args } = buildChildInvocation(input({ definition: definition({ thinking: 'high' }) }));
      assert.equal(value(args, '--thinking'), 'high');
    });

    it('uses the parent level when the definition has none', () => {
      assert.equal(value(buildChildInvocation(input()).args, '--thinking'), 'medium');
    });
  });

  describe('--tools', () => {
    it('passes the computed tool set explicitly as a comma-separated list', () => {
      const { args } = buildChildInvocation(
        input({
          definition: definition({ tools: ['read', 'grep', 'bash'], disallowedTools: ['bash'] }),
          parent: parent({ activeTools: ['read', 'grep', 'bash', 'edit'] }),
        }),
      );
      assert.equal(withoutSentinel(value(args, '--tools')), 'read,grep');
      assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    });

    it('passes the inherited tool set explicitly without the subagent tools', () => {
      const { args } = buildChildInvocation(input());
      assert.equal(withoutSentinel(value(args, '--tools')), 'read,bash,edit,write');
      assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
    });
  });

  describe('--exclude-tools', () => {
    it('passes the subagent tools when the definition disallows nothing', () => {
      const { args } = buildChildInvocation(input());
      assert.equal(
        withoutSentinel(value(args, '--exclude-tools')),
        'Agent,SendMessage,TaskStop,mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource',
      );
      assert.ok(excludedOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --exclude-tools`);
    });

    it('passes disallowedTools together with the subagent tools, without duplicates', () => {
      const { args } = buildChildInvocation(input({ definition: definition({ disallowedTools: ['bash', 'Agent', 'mcp__*'] }) }));
      assert.equal(
        withoutSentinel(value(args, '--exclude-tools')),
        'bash,Agent,mcp__*,SendMessage,TaskStop,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource',
      );
      assert.ok(excludedOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --exclude-tools`);
    });

    it('excludes disallowedTools when tools is a pattern', () => {
      const { args } = buildChildInvocation(input({ definition: definition({ tools: ['*'], disallowedTools: ['bash'] }) }));
      assert.equal(withoutSentinel(value(args, '--tools')), 'read,edit,write');
      assert.ok(toolEntriesOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --tools`);
      assert.equal(
        withoutSentinel(value(args, '--exclude-tools')),
        'bash,Agent,SendMessage,TaskStop,mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource',
      );
      assert.ok(excludedOf(args).includes(MCP_SENTINEL), `${MCP_SENTINEL} in --exclude-tools`);
    });
  });

  it('appends the system prompt file', () => {
    assert.equal(value(buildChildInvocation(input()).args, '--append-system-prompt'), '/tmp/prompt-abc.md');
  });

  describe('session', () => {
    it('stores the child session under the main session subagents directory', () => {
      const { args } = buildChildInvocation(input());
      assert.equal(value(args, '--session-dir'), subagentSessionDir(sessionFile));
      assert.equal(args.includes('--session'), false);
      assert.equal(args.includes('--no-session'), false);
    });

    it('passes --session only when resuming', () => {
      const resume = '/home/u/.pi/agent/sessions/--work--/0198c0de-1a2b-7c3d-8e4f-0123456789ab/subagents/child.jsonl';
      const { args } = buildChildInvocation(input({ resumeSessionFile: resume }));
      assert.equal(value(args, '--session'), resume);
    });

    it('passes --no-session when the main session is not persisted', () => {
      const { args } = buildChildInvocation(input({ parent: parent({ sessionFile: undefined }) }));
      assert.equal(args.includes('--no-session'), true);
      assert.equal(args.includes('--session-dir'), false);
      assert.equal(args.includes('--session'), false);
    });
  });

  it('names the child "<type>: <description>"', () => {
    assert.equal(value(buildChildInvocation(input()).args, '--name'), 'reviewer: Review the diff');
  });

  it('passes --approve when the project is trusted by a decision', () => {
    const { args } = buildChildInvocation(input());
    assert.equal(args.includes('--approve'), true);
    assert.equal(args.includes('--no-approve'), false);
  });

  it('passes --no-approve when no decision trusts the project', () => {
    const { args } = buildChildInvocation(input({ parent: parent({ projectTrustDecided: false }) }));
    assert.equal(args.includes('--no-approve'), true);
    assert.equal(args.includes('--approve'), false);
  });

  describe('extensions from the parent command line', () => {
    it('forwards every -e path in order', () => {
      const { args } = buildChildInvocation(
        input({ parent: parent({ cli: { extensions: ['./a.ts', '/abs/b.ts'], noExtensions: false } }) }),
      );
      assert.deepEqual(values(args, '-e'), ['./a.ts', '/abs/b.ts']);
      assert.equal(args.includes('--no-extensions'), false);
    });

    it('forwards --no-extensions', () => {
      const { args } = buildChildInvocation(input({ parent: parent({ cli: { extensions: ['./only.ts'], noExtensions: true } }) }));
      assert.equal(args.includes('--no-extensions'), true);
      assert.deepEqual(values(args, '-e'), ['./only.ts']);
    });

    it('adds neither when the parent used neither', () => {
      const { args } = buildChildInvocation(input());
      assert.equal(args.includes('-e'), false);
      assert.equal(args.includes('--no-extensions'), false);
    });
  });

  describe('isolation flags from the parent command line', () => {
    const cases = [
      { field: 'noMcp', flag: '--no-mcp' },
      { field: 'noSkills', flag: '--no-skills' },
      { field: 'noContextFiles', flag: '--no-context-files' },
    ] as const;

    // An active MCP tool keeps the child's tool selection from adding --no-mcp on its own.
    const activeTools = ['read', 'bash', 'mcp__srv__tool'];

    for (const { field, flag } of cases) {
      it(`forwards ${flag} when the parent had it`, () => {
        const cli = { extensions: [], noExtensions: false, [field]: true } as ParentState['cli'];
        const { args } = buildChildInvocation(input({ parent: parent({ cli, activeTools }) }));
        assert.equal(args.includes(flag), true, `${flag} is forwarded`);
        for (const other of cases) {
          if (other.flag !== flag) assert.equal(args.includes(other.flag), false, `${other.flag} is not added`);
        }
      });

      it(`omits ${flag} when the parent did not have it`, () => {
        const cli = { extensions: [], noExtensions: false, [field]: false } as ParentState['cli'];
        const { args } = buildChildInvocation(input({ parent: parent({ cli, activeTools }) }));
        assert.equal(args.includes(flag), false);
      });
    }
  });

  it('never carries a prompt: every token is a known flag or its value', () => {
    const withValue = new Set([
      '--mode',
      '--model',
      '--thinking',
      '--tools',
      '--exclude-tools',
      '--append-system-prompt',
      '--session-dir',
      '--session',
      '--name',
      '-e',
    ]);
    const bare = new Set(['--no-session', '--approve', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files']);
    const { args } = buildChildInvocation(
      input({
        resumeSessionFile: '/s/child.jsonl',
        parent: parent({ cli: { extensions: ['./x.ts'], noExtensions: true } }),
      }),
    );
    for (let i = 0; i < args.length; i++) {
      if (withValue.has(args[i])) i++;
      else assert.ok(bare.has(args[i]), `unexpected argument ${JSON.stringify(args[i])}`);
    }
  });

  it('sets the environment to the parent environment plus PI_SUBAGENT_DEPTH=1', () => {
    assert.equal(SUBAGENT_DEPTH_ENV, 'PI_SUBAGENT_DEPTH');
    const env = { HOME: '/home/u', PATH: '/usr/bin', FOO: 'bar' };
    const { env: childEnv } = buildChildInvocation(input({ parent: parent({ env }) }));
    assert.deepEqual(childEnv, { HOME: '/home/u', PATH: '/usr/bin', FOO: 'bar', PI_SUBAGENT_DEPTH: '1' });
    assert.equal('PI_SUBAGENT_DEPTH' in env, false);
  });
});
