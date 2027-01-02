import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_OUTPUT_BYTES } from '../../../extensions/subagents/output.ts';
import { createRegistry, type Registry, type RunView } from '../../../extensions/subagents/registry.ts';
import type { LaunchInput } from '../../../extensions/subagents/run.ts';
import { fakeSpawner, waitFor, type FakeChild, type FakeSpawner } from './fake-child.ts';

/** The aggregate bytes of output that terminal runs keep in memory; the oldest runs' output is released first. */
export const TERMINAL_OUTPUT_BUDGET_BYTES = 8 * 1024 * 1024;
/** The final text of a terminal run whose output was released to stay within the budget. */
export const RELEASED_OUTPUT_TEXT = '[output released from memory]';
/** The final text a terminal run keeps at most (`RETAINED_TEXT_BYTES` in the registry). */
export const RETAINED_TEXT_BYTES = 2 * MAX_OUTPUT_BYTES;
/** Enough runs at the retained cap to exceed the budget by more than one run. */
export const RUNS = Math.ceil(TERMINAL_OUTPUT_BUDGET_BYTES / RETAINED_TEXT_BYTES) + 16;

export interface Harness {
  registry: Registry;
  spawner: FakeSpawner;
  launches: Array<{ agentId: string; input: LaunchInput }>;
}

export interface HarnessOptions {
  /** Whether the child reports a session file the registry accepts; default false. */
  withSession?: boolean;
  /** Whether the child exits once its stdin closes; default true. Otherwise it lingers until the test exits it. */
  exitOnEof?: boolean;
  maxConcurrent?: number;
}

export function createRetentionHarness(
  { withSession = false, exitOnEof = true, maxConcurrent = 4 }: HarnessOptions = {},
  tempDirs: string[] = [],
  registries: Registry[] = [],
): Harness {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'registry-terminal-retention-')));
  tempDirs.push(dir);
  const spawner = fakeSpawner({ exitOnEof, ...(withSession ? { sessionDir: dir } : {}) });
  const launches: Harness['launches'] = [];
  const registry = createRegistry({
    maxConcurrent,
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (input: LaunchInput) => {
        launches.push({ agentId, input });
        return { command: 'fake-pi', args: [] };
      },
    }),
    runDefaults: {
      spawn: spawner.spawn,
      systemPromptDir: dir,
      sessionDir: dir,
      createSystemPromptDir: async () => {},
      requestTimeoutMs: 2_000,
      abortGraceMs: 1_000,
      // A lingering child stays until the test exits it.
      stdinCloseGraceMs: exitOnEof ? 200 : 60_000,
      sigtermGraceMs: exitOnEof ? 200 : 60_000,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, spawner, launches };
}

export const line = (value: unknown) => `${JSON.stringify(value)}\n`;
export const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } };

/** Writes one assistant turn whose text is `text`. */
export function answer(child: FakeChild, text: string): void {
  const message = { role: 'assistant', content: [{ type: 'text', text }], usage, stopReason: 'stop', timestamp: 1 };
  child.writeStdout(line({ type: 'agent_start' }));
  child.writeStdout(line({ type: 'turn_start' }));
  child.writeStdout(line({ type: 'message_start', message: { ...message, content: [], stopReason: 'pending' } }));
  child.writeStdout(line({ type: 'message_end', message }));
  child.writeStdout(line({ type: 'turn_end', message, toolResults: [] }));
}

export function finish(child: FakeChild): void {
  child.writeStdout(line({ type: 'agent_end', messages: [], willRetry: false }));
  child.settle();
}

/** The child of the `index`th spawn, once it received its prompt. */
export async function prompted(h: Harness, index: number): Promise<FakeChild> {
  await waitFor(() => h.spawner.children[index]?.commands.some((command) => command.type === 'prompt') === true, `spawn ${index} prompted`);
  return h.spawner.children[index]!;
}

/** Starts a run whose child answers `text` once and ends; resolves once the run is terminal. */
export async function completedRun(h: Harness, text: string, stderr = ''): Promise<string> {
  const index = h.spawner.children.length;
  const { agentId } = h.registry.start({ type: 'general-purpose', description: `run ${index}`, prompt: 'p' });
  const child = await prompted(h, index);
  if (stderr !== '') child.writeStderr(stderr);
  answer(child, text);
  finish(child);
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  return agentId;
}

export const bytes = (text: string | undefined) => Buffer.byteLength(text ?? '', 'utf8');

/**
 * The output a terminal run keeps: its published final text, stderr tail and reason (child-supplied diagnostics of up to
 * MAX_OUTPUT_BYTES), and its transcript's last text and activity. The released text is one shared constant and is not
 * counted.
 */
export async function retainedBytes(h: Harness, agentId: string): Promise<number> {
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  if (outcome.kind !== 'terminal') return 0;
  const view = h.registry.get(agentId) as RunView;
  return (
    (outcome.summary.finalText === RELEASED_OUTPUT_TEXT ? 0 : bytes(outcome.summary.finalText)) +
    bytes(outcome.summary.stderrTail) +
    bytes(outcome.summary.reason) +
    bytes(view.transcript.lastAssistantText) +
    bytes(view.activity.join('\n'))
  );
}

export async function finalText(h: Harness, agentId: string): Promise<string> {
  const outcome = await h.registry.wait(agentId);
  assert.equal(outcome.kind, 'terminal');
  return outcome.kind === 'terminal' ? outcome.summary.finalText : '';
}

/** Compares long texts by identity, reporting only their size and head on a mismatch. */
export function assertText(actual: string, expected: string, what: string): void {
  assert.ok(actual === expected, `${what}: got ${bytes(actual)} bytes starting ${JSON.stringify(actual.slice(0, 40))}`);
}

/** The output all terminal runs `ids` keep, as `retainedBytes` counts it. */
export async function totalRetained(h: Harness, ids: readonly string[]): Promise<number> {
  const sizes = await Promise.all(ids.map((agentId) => retainedBytes(h, agentId)));
  let total = 0;
  for (const size of sizes) total += size;
  return total;
}

export async function releasedCount(h: Harness, ids: readonly string[]): Promise<number> {
  let released = 0;
  for (const agentId of ids) if ((await finalText(h, agentId)) === RELEASED_OUTPUT_TEXT) released++;
  return released;
}
