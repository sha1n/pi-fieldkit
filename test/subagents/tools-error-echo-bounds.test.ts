import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from '../../extensions/subagents/output.ts';
import type { Registry } from '../../extensions/subagents/registry.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { SubagentTools } from '../../extensions/subagents/tools.ts';
import { waitFor } from '../helpers/wait.ts';
import { fakeSpawner, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

const WORKER = { name: 'worker', description: 'a test worker', systemPrompt: '', source: 'built-in' } as AgentDefinition;
const MODELS = [
  { provider: 'anthropic', id: 'claude-sonnet-4' },
  { provider: 'openai', id: 'gpt-5' },
];

const tempDirs: string[] = [];
const registries: Registry[] = [];
after(async () => {
  await Promise.all(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

type Execute = (id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: undefined, ctx: unknown) => Promise<ToolResult>;

const CONTEXT = {
  cwd: import.meta.dirname,
  hasUI: false,
  mode: 'print',
  model: { provider: 'anthropic', id: 'claude-opus-4' },
  modelRegistry: { getAvailable: () => MODELS, getAll: () => MODELS },
};

const execute = (tool: { execute: unknown }, params: Record<string, unknown>) =>
  (tool.execute as Execute)('call_1', params, new AbortController().signal, undefined, CONTEXT);

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('');

interface Harness {
  registry: Registry;
  tools: SubagentTools;
  spawner: FakeSpawner;
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'tools-error-echo-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ ackSteer: false, exitOnEof: true });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
    runDefaults: { spawn: spawner.spawn, systemPromptDir: dir },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  const tools = createSubagentTools({
    registry,
    definitions: () => [WORKER],
    settings: () => DEFAULT_SETTINGS,
    foregroundOnly: () => false,
  });
  return { registry, tools, spawner };
}

/** Model-supplied values that break one cap each. */
const VALUES: ReadonlyArray<[string, string]> = [
  ['a 100 KiB value', 'x'.repeat(100 * 1024)],
  ['a 100 KiB value of multi-byte characters', 'é'.repeat(50 * 1024)],
  ['a value with 1000 newlines', Array.from({ length: 1001 }, (_, i) => `v${i}`).join('\n')],
];

/** C0 and C1 controls other than a newline, which `assertWithinCaps` already counts. */
const TERMINAL_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const CONTROL_VALUE = `evil\u001b]8;;https://example.invalid\u0007link\u001b]8;;\u0007\u001b[2J\u009b31m\r\u0008id`;

function assertWithinCaps(result: ToolResult): void {
  const text = textOf(result);
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n').length;
  assert.ok(bytes <= MAX_OUTPUT_BYTES, `the result is ${bytes} bytes, over ${MAX_OUTPUT_BYTES}`);
  assert.ok(lines <= MAX_OUTPUT_LINES, `the result is ${lines} lines, over ${MAX_OUTPUT_LINES}`);
  assert.ok(!text.includes('\uFFFD'), 'the cut split a UTF-8 sequence');
}

function assertNoTerminalControls(result: ToolResult): void {
  const text = textOf(result);
  const match = TERMINAL_CONTROL.exec(text);
  assert.equal(match, null, `the result carries U+${match?.[0].codePointAt(0)?.toString(16).padStart(4, '0')}`);
}

describe('the unknown-model error clips the echoed value', () => {
  for (const [label, model] of VALUES) {
    it(`stays within ${MAX_OUTPUT_BYTES} bytes and ${MAX_OUTPUT_LINES} lines for ${label}, starting nothing`, async () => {
      const h = harness();
      const result = await execute(h.tools.agent, { description: 'd', prompt: 'p', subagent_type: 'worker', model });
      assert.equal(result.isError, true);
      assert.match(textOf(result), /^Unknown model "/);
      assertWithinCaps(result);
      assert.ok(!textOf(result).includes(model.slice(0, 4096)), 'the value was echoed unclipped');
      assert.equal(h.registry.list().length, 0);
    });
  }

  it('passes no terminal control characters of the value through raw', async () => {
    const h = harness();
    const result = await execute(h.tools.agent, { description: 'd', prompt: 'p', subagent_type: 'worker', model: CONTROL_VALUE });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Unknown model "/);
    assertNoTerminalControls(result);
  });
});

describe('the unknown-agent error clips the echoed id', () => {
  const tools: ReadonlyArray<[string, (h: Harness, id: string) => Promise<ToolResult>]> = [
    ['SendMessage', (h, id) => execute(h.tools.sendMessage, { to: id, message: 'hi' })],
    ['TaskStop', (h, id) => execute(h.tools.taskStop, { task_id: id })],
  ];
  for (const [tool, call] of tools) {
    for (const [label, id] of VALUES) {
      it(`${tool} stays within ${MAX_OUTPUT_BYTES} bytes and ${MAX_OUTPUT_LINES} lines for ${label}`, async () => {
        const result = await call(harness(), id);
        assert.equal(result.isError, true);
        assert.match(textOf(result), /^Unknown agent id "/);
        assertWithinCaps(result);
        assert.ok(!textOf(result).includes(id.slice(0, 4096)), 'the id was echoed unclipped');
      });
    }

    it(`${tool} passes no terminal control characters of the id through raw`, async () => {
      const result = await call(harness(), CONTROL_VALUE);
      assert.equal(result.isError, true);
      assert.match(textOf(result), /^Unknown agent id "/);
      assertNoTerminalControls(result);
    });
  }
});

describe('a failure the subagent reports over RPC is labelled with its source', () => {
  it('a rejected steer reads "subagent RPC error: <the child error>" in the SendMessage result', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
    await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
    const pending = execute(h.tools.sendMessage, { to: agentId, message: 'steer me' });
    const child: FakeChild = h.spawner.children[0]!;
    await waitFor(() => child.commands.some((command) => command.type === 'steer'), 'the steer command');
    const steer = child.commands.find((command) => command.type === 'steer')!;
    child.writeStdout(
      `${JSON.stringify({ type: 'response', id: steer.id, command: 'steer', success: false, error: 'steering is not allowed now' })}\n`,
    );
    const result = await pending;
    assert.equal(result.isError, true);
    assert.equal(textOf(result), `Could not send the message to agent ${agentId}: subagent RPC error: steering is not allowed now`);
  });
});
