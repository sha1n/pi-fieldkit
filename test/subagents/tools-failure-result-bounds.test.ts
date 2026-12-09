import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { AgentDefinition } from '../../extensions/subagents/definitions.ts';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from '../../extensions/subagents/output.ts';
import type { Registry } from '../../extensions/subagents/registry.ts';
import type { SpawnFunction } from '../../extensions/subagents/rpc-child.ts';
import { DEFAULT_SETTINGS } from '../../extensions/subagents/settings.ts';
import type { SubagentTools } from '../../extensions/subagents/tools.ts';
import { waitFor } from '../helpers/wait.ts';
import { asSpawn, fakeSpawner, type FakeChild, type FakeSpawner } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createRegistry } = await import('../../extensions/subagents/registry.ts');
const { createSubagentTools } = await import('../../extensions/subagents/tools.ts');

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

/** Child error texts that break one cap each: the byte cap alone, and the line cap with few bytes. */
const ERRORS: ReadonlyArray<[string, string]> = [
  ['a 16 KiB error', 'e'.repeat(MAX_OUTPUT_BYTES)],
  ['a 16 KiB error of multi-byte characters', 'é'.repeat(MAX_OUTPUT_BYTES / 2)],
  ['a short error of 1000 lines', Array.from({ length: 1000 }, (_, i) => `l${i}`).join('\n')],
];

function assertWithinCaps(result: ToolResult): void {
  const text = textOf(result);
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n').length;
  assert.ok(bytes <= MAX_OUTPUT_BYTES, `the result is ${bytes} bytes, over ${MAX_OUTPUT_BYTES}`);
  assert.ok(lines <= MAX_OUTPUT_LINES, `the result is ${lines} lines, over ${MAX_OUTPUT_LINES}`);
  assert.ok(!text.includes('\uFFFD'), 'the cut split a UTF-8 sequence');
}

interface Harness {
  registry: Registry;
  tools: SubagentTools;
  spawner: FakeSpawner;
}

function harness(spawn?: (spawner: FakeSpawner) => SpawnFunction): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'tools-failure-bounds-'));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ ackSteer: false, exitOnEof: true });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({ systemPrompt: 'You are a test subagent.\n', buildLaunch: () => ({ command: 'fake-pi', args: [] }) }),
    runDefaults: { spawn: spawn ? spawn(spawner) : spawner.spawn, systemPromptDir: dir },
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

const failure = (command: Record<string, unknown>, error: string) =>
  `${JSON.stringify({ type: 'response', id: command.id, command: command.type, success: false, error })}\n`;

describe('SendMessage failure results stay within the tool-result caps', () => {
  for (const [label, error] of ERRORS) {
    it(`a steer rejected with ${label} yields a result within ${MAX_OUTPUT_BYTES} bytes and ${MAX_OUTPUT_LINES} lines`, async () => {
      const h = harness();
      const { agentId } = h.registry.start({ type: 'worker', description: 'd', prompt: 'p', background: true });
      await waitFor(() => h.registry.get(agentId)?.state === 'running', 'the run to be running');
      const pending = execute(h.tools.sendMessage, { to: agentId, message: 'steer me' });
      const child: FakeChild = h.spawner.children[0];
      await waitFor(() => child.commands.some((command) => command.type === 'steer'), 'the steer command');
      const steer = child.commands.find((command) => command.type === 'steer')!;
      child.writeStdout(failure(steer, error));
      const result = await pending;
      assert.equal(result.isError, true);
      assert.match(textOf(result), new RegExp(`^Could not send the message to agent ${agentId}: `));
      assertWithinCaps(result);
    });
  }
});

/** The fake child acknowledges every prompt; this one fails it with `error` instead. */
function failingPrompt(error: string): (spawner: FakeSpawner) => SpawnFunction {
  return (spawner) =>
    asSpawn((...args: Parameters<SpawnFunction>) => {
      const proc = spawner.spawn(...args) as ChildProcess;
      const stdin = proc.stdin!;
      const write = stdin.write.bind(stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
      stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        const command = JSON.parse(String(chunk)) as Record<string, unknown>;
        if (command.type !== 'prompt') return write(chunk, ...rest);
        proc.stdout!.emit('data', Buffer.from(failure(command, error)));
        return true;
      }) as typeof stdin.write;
      return proc;
    });
}

describe('Agent failure results stay within the tool-result caps', () => {
  for (const [label, error] of ERRORS) {
    it(`a prompt rejected with ${label} yields a result within ${MAX_OUTPUT_BYTES} bytes and ${MAX_OUTPUT_LINES} lines`, async () => {
      const h = harness(failingPrompt(error));
      const result = await execute(h.tools.agent, { description: 'd', prompt: 'p', subagent_type: 'worker' });
      assert.match(textOf(result), /failed/);
      assertWithinCaps(result);
    });
  }
});
