import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { ToolExposure, ToolInfo } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { buildChildInvocation, type ParentState, parentToolReach } from '../../extensions/subagents/invocation.ts';
import { selectedToolsOf } from './fixtures/child-tool-args.ts';

// pi 1.8.0 names an MCP tool `mcp__<server>__<tool>` with every character outside `[A-Za-z0-9_]`
// replaced by `_` (`@earendil-works/pi-mcp` `dist/naming.js` `createMcpToolName`). When that name is
// already owned by another server's tool, the later registrant gets `<name[0, 55)>_<8 hex>` instead
// (`dist/extensions/mcp/index.js` `assignName`, `toolOwners`), so which operation keeps the plain name
// depends on the order servers connect. A child connects its servers itself, so the plain name of a
// pair that collides in the parent may select the other operation in the child. A hashed name is
// derived from the server and tool, but a server may offer a tool whose literal name equals another
// server's hashed name, so a hashed sibling of a colliding plain name may bind to another operation too.

/** The name pi gives a tool that keeps its plain name. */
const plainName = (server: string, tool: string) => `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, '_');

/** The name pi gives a later registrant whose plain name is taken; the hash stands in for pi's. */
const hashedName = (server: string, tool: string, hash: string) => `${plainName(server, tool).slice(0, 55)}_${hash}`;

function mcpTool(name: string, server: string, exposure: ToolExposure = 'codemode'): ToolInfo {
  return {
    name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    exposure,
    namespace: { name: `mcp__${server.replace(/-/g, '_')}`, aliases: [server] },
    sourceInfo: { path: '<mcp>', source: 'builtin:mcp', scope: 'user', origin: 'top-level' },
  };
}

function plainTool(name: string, exposure: ToolExposure, reaches = false): ToolInfo {
  return {
    name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    exposure,
    sourceInfo: { path: `<${name}>`, source: 'test', scope: 'user', origin: 'top-level' },
    ...(reaches ? { reachesTools: () => 'all' as const } : {}),
  };
}

const definition: AgentDefinition = {
  name: 'general-purpose',
  description: 'General work',
  systemPrompt: 'You do general work.',
  background: false,
  source: 'user',
  filePath: '/home/u/.pi/agent/agents/general-purpose.md',
};

/** The child's selected tools when the parent's `pi.getAllTools()` lists `mcpTools` after `read` and `codemode`. */
function childTools(mcpTools: readonly ToolInfo[]): string[] {
  const allTools = [plainTool('read', 'direct'), plainTool('codemode', 'direct', true), ...mcpTools];
  const activeTools = allTools.filter((tool) => tool.exposure === 'direct').map((tool) => tool.name);
  const parent: ParentState = {
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'medium',
    activeTools,
    ...parentToolReach(allTools),
    sessionFile: '/home/u/.pi/agent/sessions/--work--/2025-01-01_main.jsonl',
    projectTrustDecided: true,
    cli: { extensions: [], noExtensions: false },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
  };
  return selectedToolsOf(buildChildInvocation({ definition, description: 'Do the work', parent, systemPromptFile: '/tmp/prompt.md' }).args);
}

describe('a child gets no MCP tool name that registration order binds', () => {
  // Server `a` offers `b__c` and server `a__b` offers `c`: both are `mcp__a__b__c` before disambiguation.
  const shared = plainName('a', 'b__c');
  const sibling = (server: string, tool: string) => hashedName(server, tool, '1a2b3c4d');

  it('withholds the plain name when the first server to register keeps it', () => {
    const tools = childTools([mcpTool(shared, 'a'), mcpTool(sibling('a__b', 'c'), 'a__b')]);
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds the plain name when the other server registered first', () => {
    const tools = childTools([mcpTool(shared, 'a__b'), mcpTool(sibling('a', 'b__c'), 'a')]);
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds the plain name whatever order pi.getAllTools() lists the pair in', () => {
    const tools = childTools([mcpTool(sibling('a__b', 'c'), 'a__b'), mcpTool(shared, 'a')]);
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds a plain name that two server names normalize to', () => {
    // Servers `x.y` and `x_y` both name their tool `t` as `mcp__x_y__t`.
    const name = plainName('x.y', 't');
    const tools = childTools([mcpTool(name, 'x.y'), mcpTool(hashedName('x_y', 't', '9f8e7d6c'), 'x_y')]);
    assert.ok(!tools.includes(name), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds the plain name when its disambiguated sibling is hidden', () => {
    const tools = childTools([mcpTool(shared, 'a'), mcpTool(sibling('a__b', 'c'), 'a__b', 'hidden')]);
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds an active direct MCP tool whose plain name is shared', () => {
    const tools = childTools([mcpTool(shared, 'a', 'direct'), mcpTool(sibling('a__b', 'c'), 'a__b')]);
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
  });

  it('withholds a shared plain name longer than the hashed prefix', () => {
    const tool = `b__${'x'.repeat(50)}`;
    const name = plainName('a', tool);
    assert.ok(name.length > 55 && name.length <= 64);
    const tools = childTools([mcpTool(name, 'a'), mcpTool(hashedName('a__b', tool.slice(3), '0badf00d'), 'a__b')]);
    assert.ok(!tools.includes(name), `the plain name stays out of the child: ${tools.join(',')}`);
  });
});

/** pi's hash suffix for `server` and `tool` (`createMcpToolName`). */
const mcpHash = (server: string, tool: string) => createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 8);

/**
 * The names pi registers when servers, one tool each, connect in `order` (`assignName`): a plain name
 * another server's tool owns is hashed; a later registrant of a name replaces the earlier one.
 */
function registeredNames(order: readonly (readonly [server: string, tool: string])[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [server, tool] of order) {
    const plain = plainName(server, tool);
    const name = owners.has(plain) && owners.get(plain) !== server ? hashedName(server, tool, mcpHash(server, tool)) : plain;
    owners.set(name, server);
  }
  return owners;
}

const permutations = <T>(items: readonly T[]): T[][] =>
  items.length <= 1
    ? [[...items]]
    : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));

describe('a child gets no disambiguated sibling of a shared MCP name', () => {
  // Server `a` offers `b__c__read`, server `a__b` offers `c__read`: both are `mcp__a__b__c__read`.
  // Server `a__b__c` offers a tool literally named `read_152fe024`, which is `a__b`'s hashed name.
  const first = ['a', 'b__c__read'] as const;
  const second = ['a__b', 'c__read'] as const;
  const third = ['a__b__c', 'read_152fe024'] as const;
  const shared = plainName(...first);
  const alias = hashedName(...second, mcpHash(...second));

  it('computes the alias pi gives the second server', () => {
    assert.equal(alias, 'mcp__a__b__c__read_152fe024');
    assert.equal(plainName(...third), alias);
  });

  it('binds the alias to different operations in the parent and the child', () => {
    // The reviewer's reproduction: the alias is first the third server's, then the second's.
    const parent = registeredNames([third, first, second]);
    const child = registeredNames([second, third, first]);
    assert.equal(parent.get(alias), 'a__b');
    assert.equal(child.get(alias), 'a__b__c');
  });

  it('withholds the disambiguated sibling alongside the plain name', () => {
    const parent = registeredNames([third, first, second]);
    const tools = childTools([...parent].map(([name, server]) => mcpTool(name, server)));
    assert.ok(!tools.includes(shared), `the plain name stays out of the child: ${tools.join(',')}`);
    assert.ok(!tools.includes(alias), `the disambiguated sibling stays out of the child: ${tools.join(',')}`);
  });

  it('withholds the disambiguated sibling when it is active', () => {
    const tools = childTools([mcpTool(shared, 'a'), mcpTool(alias, 'a__b', 'direct')]);
    assert.ok(!tools.includes(alias), `the disambiguated sibling stays out of the child: ${tools.join(',')}`);
  });

  it('withholds every MCP name of a colliding set, whatever order servers connect and pi.getAllTools() lists them in', () => {
    for (const order of permutations([first, second, third])) {
      const registered = [...registeredNames(order)];
      for (const listing of permutations(registered)) {
        const tools = childTools(listing.map(([name, server]) => mcpTool(name, server)));
        const leaked = tools.filter((tool) => tool.startsWith('mcp__'));
        assert.deepEqual(leaked, [], `connect ${order.map(([s]) => s).join(',')}, list ${listing.map(([n]) => n).join(',')}`);
      }
    }
  });
});

describe('a child keeps MCP tool names no other operation shares', () => {
  it('keeps a disambiguated name whose plain name is not listed', () => {
    const hashed = hashedName('a__b', 'c', '1a2b3c4d');
    const tools = childTools([mcpTool(plainName('a', 'x'), 'a'), mcpTool(hashed, 'a__b')]);
    assert.ok(tools.includes(hashed), `the hashed name reaches the child: ${tools.join(',')}`);
  });

  it('keeps names of servers whose namespaces nest but whose tools do not collide', () => {
    const names = [plainName('a', 'x'), plainName('a', 'b__d'), plainName('a__b', 'c')];
    const tools = childTools([mcpTool(names[0], 'a'), mcpTool(names[1], 'a'), mcpTool(names[2], 'a__b')]);
    for (const name of names) assert.ok(tools.includes(name), `${name} reaches the child: ${tools.join(',')}`);
  });

  it('keeps an unrelated name next to a disambiguated pair', () => {
    const tools = childTools([
      mcpTool(plainName('a', 'b__c'), 'a'),
      mcpTool(hashedName('a__b', 'c', '1a2b3c4d'), 'a__b'),
      mcpTool(plainName('a', 'x'), 'a'),
    ]);
    assert.ok(tools.includes(plainName('a', 'x')), `mcp__a__x reaches the child: ${tools.join(',')}`);
  });

  it('keeps both names pi hashes when one server offers tools that normalize alike', () => {
    // pi hashes every tool of one server whose names normalize alike (`a-b`, `a_b`), in any order.
    const names = [hashedName('s', 'a-b', '11111111'), hashedName('s', 'a_b', '22222222')];
    const tools = childTools(names.map((name) => mcpTool(name, 's')));
    for (const name of names) assert.ok(tools.includes(name), `${name} reaches the child: ${tools.join(',')}`);
  });
});
