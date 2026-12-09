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
import { fakeSpawner, type FakeSpawner } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const toolsModule = await import('../../extensions/subagents/tools.ts');
const { createSubagentTools } = toolsModule;

/** The contract's budget; the sizes below use it directly so a missing export still fails on behavior. */
const ONE_MIB = 1024 * 1024;
const PROMPT_TOO_LARGE = 'The prompt is larger than 1 MiB.';
const MESSAGE_TOO_LARGE = 'The message is larger than 1 MiB.';

const WORKER = { name: 'worker', description: 'a test worker', systemPrompt: '', source: 'built-in' } as AgentDefinition;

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

const execute = (tool: { execute: unknown }, params: Record<string, unknown>) =>
  (tool.execute as Execute)('call_1', params, new AbortController().signal, undefined, {
    cwd: import.meta.dirname,
    hasUI: false,
    mode: 'print',
  });

const textOf = (result: ToolResult) => result.content.map((block) => block.text ?? '').join('');

interface Harness {
  registry: Registry;
  tools: SubagentTools;
  spawner: FakeSpawner;
}

function harness(maxConcurrent = 4): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'tools-input-budget-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ exitOnEof: true, sessionDir: dir });
  const registry = createRegistry({
    maxConcurrent,
    resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
    runDefaults: { spawn: spawner.spawn, systemPromptDir: dir, sessionDir: dir },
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

/** Over the budget by bytes, and also by code units for single-byte text. */
const OVERSIZED: ReadonlyArray<[string, string]> = [
  ['one byte over 1 MiB of ASCII', 'a'.repeat(ONE_MIB + 1)],
  // 524,289 code units but 1,048,578 UTF-8 bytes: a code-unit count would let it through.
  ['multi-byte text over 1 MiB in UTF-8 bytes but under it in code units', 'é'.repeat(ONE_MIB / 2 + 1)],
  // Each astral character is 2 code units and 4 bytes.
  ['astral characters over 1 MiB in UTF-8 bytes', '😀'.repeat(ONE_MIB / 4 + 1)],
];

/** Exactly at the budget in UTF-8 bytes. */
const AT_BUDGET: ReadonlyArray<[string, string]> = [
  ['exactly 1 MiB of ASCII', 'a'.repeat(ONE_MIB)],
  ['exactly 1 MiB of two-byte characters', 'é'.repeat(ONE_MIB / 2)],
  // JSON escapes each as `\u0001`, six bytes: the serialized command is about 6 MiB, and stdin limits must admit it.
  ['exactly 1 MiB of control characters that JSON escapes to six bytes each', '\u0001'.repeat(ONE_MIB)],
];

function assertBoundedRefusal(result: ToolResult, expected: string): void {
  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.equal(text, expected);
  assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_OUTPUT_BYTES && text.split('\n').length <= MAX_OUTPUT_LINES);
}

describe('the input byte budget', () => {
  it('is exported from tools.ts as MAX_INPUT_BYTES, 1 MiB', () => {
    assert.equal((toolsModule as Record<string, unknown>).MAX_INPUT_BYTES, ONE_MIB);
  });
});

describe('Agent refuses a prompt over the input byte budget before creating a run', () => {
  for (const [label, prompt] of OVERSIZED) {
    it(`refuses ${label} with a fixed error, starting, queueing and spawning nothing`, async () => {
      const h = harness();
      const result = await execute(h.tools.agent, { description: 'd', prompt, subagent_type: 'worker', run_in_background: true });
      assertBoundedRefusal(result, PROMPT_TOO_LARGE);
      assert.equal(h.registry.list().length, 0, 'no run was created');
      assert.equal(h.spawner.children.length, 0, 'no child was spawned');
    });
  }

  it('refuses an oversized prompt while the concurrency limit is reached, without queueing it', async () => {
    const h = harness(1);
    const first = await execute(h.tools.agent, { description: 'd', prompt: 'p', subagent_type: 'worker', run_in_background: true });
    assert.notEqual(first.isError, true, textOf(first));
    await waitFor(() => h.spawner.children.length === 1, 'the first run to spawn');
    const result = await execute(h.tools.agent, {
      description: 'd',
      prompt: 'a'.repeat(ONE_MIB + 1),
      subagent_type: 'worker',
      run_in_background: true,
    });
    assertBoundedRefusal(result, PROMPT_TOO_LARGE);
    assert.equal(h.registry.list().length, 1, 'the oversized prompt was not queued');
  });

  for (const [label, prompt] of AT_BUDGET) {
    it(`accepts ${label} and sends it to the child`, async () => {
      const h = harness();
      const result = await execute(h.tools.agent, { description: 'd', prompt, subagent_type: 'worker', run_in_background: true });
      assert.notEqual(result.isError, true, textOf(result).slice(0, 200));
      await waitFor(() => h.spawner.children[0]?.commands.some((command) => command.type === 'prompt') ?? false, 'the prompt command');
      const sent = h.spawner.children[0]!.commands.find((command) => command.type === 'prompt')!;
      assert.equal(sent.message, prompt);
    });
  }
});

describe('SendMessage refuses a message over the input byte budget before writing it', () => {
  for (const [label, message] of OVERSIZED) {
    it(`refuses ${label} to a running agent with a fixed error, writing no steer`, async () => {
      const h = harness();
      const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
      await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
      const result = await execute(h.tools.sendMessage, { to: agentId, message });
      assertBoundedRefusal(result, MESSAGE_TOO_LARGE);
      assert.ok(!h.spawner.children[0]!.commands.some((command) => command.type === 'steer'), 'no steer was written');
    });

    it(`refuses ${label} to a finished agent with a fixed error, resuming nothing`, async () => {
      const h = harness();
      const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
      await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
      h.spawner.children[0]!.settle();
      await waitFor(() => h.registry.get(agentId)?.state === 'completed', 'the run to complete');
      const spawned = h.spawner.children.length;
      const result = await execute(h.tools.sendMessage, { to: agentId, message, run_in_background: true });
      assertBoundedRefusal(result, MESSAGE_TOO_LARGE);
      assert.equal(h.registry.get(agentId)?.state, 'completed', 'the run was not resumed');
      assert.equal(h.spawner.children.length, spawned, 'no child was spawned');
    });
  }

  it('resumes a finished agent with a small message, so the refusals above are the budget and not the resume failing', async () => {
    const h = harness();
    const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
    await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
    h.spawner.children[0]!.settle();
    await waitFor(() => h.registry.get(agentId)?.state === 'completed', 'the run to complete');
    const result = await execute(h.tools.sendMessage, { to: agentId, message: 'continue', run_in_background: true });
    assert.notEqual(result.isError, true, textOf(result));
    await waitFor(() => h.spawner.children.length === 2, 'the resumed child to spawn');
  });

  for (const [label, message] of AT_BUDGET) {
    it(`accepts ${label} as a steer for a running agent`, async () => {
      const h = harness();
      const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
      await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
      const result = await execute(h.tools.sendMessage, { to: agentId, message });
      assert.notEqual(result.isError, true, textOf(result).slice(0, 200));
      const steer = h.spawner.children[0]!.commands.find((command) => command.type === 'steer');
      assert.equal(steer?.message, message);
    });
  }
});
