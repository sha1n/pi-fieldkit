import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUILT_IN_DEFINITIONS, MAX_NAME_CHARS, type AgentDefinition } from '../../extensions/subagents/definitions.ts';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import { plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';

registerPiStubs();
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');
const { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } = await import('../../extensions/subagents/output.ts');

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function definition(name: string): AgentDefinition {
  return { name, description: `Handles ${name} work.`, systemPrompt: '', source: 'user', filePath: `/agents/${name}.md` };
}

/** A 64-character name, distinct per index. */
const longName = (i: number) => `agent-${String(i).padStart(6, '0')}-`.padEnd(64, 'x');

async function callUnknownType(definitions: AgentDefinition[], requestedType = 'missing'): Promise<string> {
  return (await unknownTypeResult(definitions, requestedType)).content.map((block) => block.text ?? '').join('\n');
}

function createTools(definitions: AgentDefinition[]) {
  return createSubagentTools({
    registry: stub<Registry>('registry'),
    definitions: () => definitions,
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
}

async function unknownTypeResult(definitions: AgentDefinition[], requestedType: string): Promise<ToolResult> {
  const tools = createTools(definitions);
  const execute = tools.agent.execute as unknown as (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: unknown,
  ) => Promise<ToolResult>;
  const result = await execute(
    'call_1',
    { description: 'd', prompt: 'p', subagent_type: requestedType },
    new AbortController().signal,
    undefined,
    stub('ctx'),
  );
  assert.equal(result.isError, true);
  return result;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
const lineCount = (text: string) => text.split('\n').length;

function assertWithinCaps(text: string): void {
  assert.ok(byteLength(text) <= MAX_OUTPUT_BYTES, `the error text is ${byteLength(text)} bytes, over the ${MAX_OUTPUT_BYTES}-byte cap`);
  assert.ok(lineCount(text) <= MAX_OUTPUT_LINES, `the error text has ${lineCount(text)} lines, over ${MAX_OUTPUT_LINES}`);
}

/** The requested type as the error text echoes it: between the first `subagent_type "` and the `". Available types:` after it. */
function echoedType(text: string): string {
  const start = text.indexOf('subagent_type "');
  const end = text.indexOf('". Available types:');
  assert.ok(start !== -1 && end > start, `the error text does not quote the requested type: ${JSON.stringify(text.slice(0, 200))}`);
  return text.slice(start + 'subagent_type "'.length, end);
}

function omittedCount(text: string): number {
  const lastLine = text.split('\n').at(-1)!;
  const omitted = /(\d+) more$/.exec(lastLine);
  assert.ok(omitted, `the error text does not end with the omission line: ${JSON.stringify(lastLine)}`);
  return Number(omitted[1]);
}

const described = (name: string, description: string): AgentDefinition => ({ ...definition(name), description });

describe('Agent with an unknown subagent_type', () => {
  it('lists every available type when there are a few', async () => {
    const text = await callUnknownType(['alpha', 'beta', 'gamma'].map(definition));
    assert.match(text, /Unknown subagent_type "missing"/);
    for (const name of ['alpha', 'beta', 'gamma']) assert.match(text, new RegExp(`- ${name}: Handles ${name} work\\.`));
    assert.doesNotMatch(text, /more/);
  });

  it('stays within the output cap the tool description states and counts the names left out', async () => {
    const total = 2000;
    const text = await callUnknownType(Array.from({ length: total }, (_, i) => definition(longName(i))));
    assert.ok(
      Buffer.byteLength(text, 'utf8') <= MAX_OUTPUT_BYTES,
      `the error text is ${Buffer.byteLength(text, 'utf8')} bytes, over the ${MAX_OUTPUT_BYTES}-byte cap`,
    );
    assert.ok(text.split('\n').length <= MAX_OUTPUT_LINES, `the error text has ${text.split('\n').length} lines, over ${MAX_OUTPUT_LINES}`);
    const listed = Array.from({ length: total }, (_, i) => longName(i)).filter((name) => text.includes(name)).length;
    assert.ok(listed > 0, 'the error text lists no available type');
    const omitted = /(\d+) more/.exec(text);
    assert.ok(omitted, 'the error text does not say how many types it left out');
    assert.equal(Number(omitted[1]), total - listed);
  });

  describe('echoes the requested type single-line and cut to the longest valid name', () => {
    const longType = 'é'.repeat(8192);
    const multiLineType = Array.from({ length: 501 }, (_, i) => `t${i}`).join('\n');
    for (const [label, definitions] of [
      ['with no definitions', [] as AgentDefinition[]],
      ['with several definitions', ['alpha', 'beta', 'gamma'].map(definition)],
    ] as const) {
      it(`cuts an 8192-character type with a marker, ${label}`, async () => {
        const text = await callUnknownType([...definitions], longType);
        assertWithinCaps(text);
        const echoed = echoedType(text);
        const kept = [...echoed].filter((char) => char === 'é').length;
        assert.ok(kept <= MAX_NAME_CHARS, `the echoed type keeps ${kept} characters of the request, over ${MAX_NAME_CHARS}`);
        assert.notEqual(echoed, 'é'.repeat(kept), 'the cut echoed type has no marker');
        for (const name of definitions.map((d) => d.name)) assert.match(text, new RegExp(`- ${name}: `));
      });

      it(`puts a type with 500 newlines on one line, ${label}`, async () => {
        const text = await callUnknownType([...definitions], multiLineType);
        assertWithinCaps(text);
        const firstLine = text.split('\n')[0]!;
        assert.match(firstLine, /^Unknown subagent_type ".*"\. Available types:/, 'the echoed type spans lines');
        assert.doesNotMatch(echoedType(text), CONTROL_CHARS);
        assert.doesNotMatch(echoedType(text), /\bt40\b/, `the echoed type is not cut to ${MAX_NAME_CHARS} characters`);
        for (const name of definitions.map((d) => d.name)) assert.match(text, new RegExp(`- ${name}: `));
      });
    }
  });

  it('skips an entry that cannot fit, still lists the entries after it and counts every skipped one', async () => {
    const definitions = [
      described('huge', 'x'.repeat(17 * 1024)),
      definition('alpha'),
      described('also-huge', 'y'.repeat(17 * 1024)),
      definition('beta'),
      ...BUILT_IN_DEFINITIONS,
    ];
    const text = await callUnknownType(definitions);
    assertWithinCaps(text);
    for (const name of ['alpha', 'beta', ...BUILT_IN_DEFINITIONS.map((d) => d.name)]) {
      assert.match(text, new RegExp(`- ${name}: `), `the error text does not list ${name}`);
    }
    assert.doesNotMatch(text, /- huge: |- also-huge: /);
    assert.equal(omittedCount(text), 2);
  });

  it('renders an error whose requested type holds escape sequences without their control characters', async () => {
    const requestedType = 'a\x1b]0;x\x07b\x9b2Jc\rd\x7fe';
    const result = await unknownTypeResult(['alpha', 'beta'].map(definition), requestedType);
    const text = result.content.map((block) => block.text ?? '').join('\n');
    type RenderResult = (result: unknown, options: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };
    const tools = createTools(['alpha', 'beta'].map(definition));
    const renderResult = (tools.agent as unknown as { renderResult: RenderResult }).renderResult;
    for (const expanded of [false, true]) {
      const lines = renderResult({ ...result, details: undefined }, { expanded, isPartial: false }, plainTheme, {
        args: {},
        state: {},
      }).render(200);
      assert.ok(
        lines.some((line) => line.includes('Unknown subagent_type')),
        'the rendered result does not show the error',
      );
      for (const line of lines)
        assert.doesNotMatch(line, CONTROL_CHARS, `a rendered line keeps a control character: ${JSON.stringify(line)}`);
    }
    assert.doesNotMatch(echoedType(text), CONTROL_CHARS, 'the model-facing text keeps control characters of the requested type');
  });

  it('stops at the line cap before the byte cap with short entries and ends with the omission line', async () => {
    const total = 2000;
    const names = Array.from({ length: total }, (_, i) => `a${i}`);
    const text = await callUnknownType(names.map((name) => described(name, 'd')));
    assertWithinCaps(text);
    assert.ok(byteLength(text) < MAX_OUTPUT_BYTES / 2, 'the short entries reach the byte cap; the case does not test the line cap');
    const listed = names.filter((name) => text.includes(`- ${name}: `)).length;
    assert.ok(listed > 0);
    assert.equal(omittedCount(text), total - listed);
  });

  for (const [label, description] of [
    ['é', 'é'.repeat(40)],
    ['emoji', '\u{1F600}'.repeat(20)],
  ] as const) {
    it(`stops at the byte cap counted in UTF-8 with ${label} descriptions and ends with the omission line`, async () => {
      const total = 300;
      const names = Array.from({ length: total }, (_, i) => `m${i}`);
      const definitions = names.map((name) => described(name, description));
      const untruncated = definitions.map((d) => `\n  - ${d.name}: ${d.description}`).join('');
      assert.ok(
        untruncated.length < MAX_OUTPUT_BYTES && byteLength(untruncated) > MAX_OUTPUT_BYTES,
        'the case does not separate characters from bytes',
      );
      const text = await callUnknownType(definitions);
      assertWithinCaps(text);
      const listed = names.filter((name) => text.includes(`- ${name}: `)).length;
      assert.ok(listed > 0 && listed < total);
      assert.equal(omittedCount(text), total - listed);
    });
  }
});
