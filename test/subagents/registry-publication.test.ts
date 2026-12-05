import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  MAX_DESCRIPTION_BYTES,
  SUBAGENT_RUN_ENTRY,
  createRegistry,
  type Registry,
  type WaitOutcome,
} from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** One run slot, so that a resume queues behind the `blocker` run. */
function harness(): Registry {
  const dir = mkdtempSync(join(tmpdir(), 'registry-publication-'));
  tempDirs.push(dir);
  const childOptions: Record<string, Record<string, unknown>> = {
    quick: { stderrOnStdinClose: 'ENDED ATTEMPT STDERR\n' },
    blocker: { responseDelayMs: 10_000 },
  };
  const registry = createRegistry({
    maxConcurrent: 1,
    resolveChild: ({ agentId, type }) => ({
      systemPrompt: 'test\n',
      buildLaunch: (): ChildLaunch => ({
        command: process.execPath,
        args: [STUB, '--scenario', 'normal'],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_OPTIONS: JSON.stringify({ sessionFile: join(dir, `${agentId}.jsonl`), ...childOptions[type] }) },
      }),
    }),
    runDefaults: {
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 200,
      stdinCloseGraceMs: 1_000,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return registry;
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Starts `quick` then `blocker`; when `quick` completes, `onEnded` runs from a synchronous subscriber. */
function startPair(registry: Registry, onEnded: (agentId: string) => void): Promise<string> {
  const quick = registry.start({ type: 'quick', description: 'quick', prompt: 'p' });
  registry.start({ type: 'blocker', description: 'blocker', prompt: 'p' });
  return new Promise((resolve) => {
    let ended = false;
    registry.subscribe((view) => {
      if (ended || view.agentId !== quick.agentId || view.state !== 'completed') return;
      ended = true;
      onEnded(quick.agentId);
      resolve(quick.agentId);
    });
  });
}

describe('terminal summary publication against an immediate resume', () => {
  it('a wait started before publication resolves with the ended attempt while the resume stays queued', async () => {
    const registry = harness();
    let outcome!: Promise<WaitOutcome>;
    const agentId = await startPair(registry, (id) => {
      outcome = registry.wait(id);
      registry.resume(id, 'again', { background: false });
    });
    const result = await within(outcome, 2_000, 'wait');
    assert.equal(result.kind, 'terminal');
    if (result.kind !== 'terminal') return;
    assert.equal(result.summary.status, 'completed');
    assert.match(result.summary.stderrTail ?? '', /ENDED ATTEMPT STDERR/);
    assert.equal(registry.get(agentId)?.state, 'queued');
  });

  it('reads the close and stderr of the ended attempt when a subscriber resumes synchronously', async () => {
    const registry = harness();
    const quick = registry.start({ type: 'quick', description: 'quick', prompt: 'p' });
    const first = registry.wait(quick.agentId);
    registry.start({ type: 'blocker', description: 'blocker', prompt: 'p' });
    registry.subscribe((view) => {
      if (view.agentId === quick.agentId && view.state === 'completed') registry.resume(view.agentId, 'again', { background: false });
    });
    const result = await within(first, 2_000, 'wait');
    assert.equal(result.kind, 'terminal');
    if (result.kind !== 'terminal') return;
    assert.match(result.summary.stderrTail ?? '', /ENDED ATTEMPT STDERR/);
  });

  it("an earlier waiter's abort does not stop the next attempt", async () => {
    const registry = harness();
    const controller = new AbortController();
    const quick = registry.start({ type: 'quick', description: 'quick', prompt: 'p' });
    const outcome = registry.wait(quick.agentId, { signal: controller.signal });
    registry.start({ type: 'blocker', description: 'blocker', prompt: 'p' });
    await new Promise<void>((resolve) =>
      registry.subscribe((view) => {
        if (view.agentId !== quick.agentId || view.state !== 'completed') return;
        registry.resume(view.agentId, 'again', { background: false });
        resolve();
      }),
    );
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(registry.get(quick.agentId)?.state, 'queued');
    const result = await within(outcome, 2_000, 'wait');
    assert.equal(result.kind, 'terminal');
  });
});

describe('a run description', () => {
  const big = 'd'.repeat(1024 * 1024);

  it('is kept to a bounded label for a started run and its summary', async () => {
    const registry = harness();
    const view = registry.start({ type: 'quick', description: big, prompt: 'p' });
    const outcome = await within(registry.wait(view.agentId), 3_000, 'wait');
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.ok(outcome.summary.description.length > 0 && Buffer.byteLength(outcome.summary.description) <= MAX_DESCRIPTION_BYTES);
    assert.ok(Buffer.byteLength(registry.get(view.agentId)!.description) <= MAX_DESCRIPTION_BYTES);
  });

  it('is kept to a bounded label for a restored run', () => {
    const restored = 'd'.repeat(8 * MAX_DESCRIPTION_BYTES);
    const registry = harness();
    registry.restore([
      {
        type: 'custom',
        customType: SUBAGENT_RUN_ENTRY,
        data: { agentId: 'bbbbbb', type: 'quick', description: restored, status: 'completed', sessionFile: '/s/b.jsonl', turns: 1 },
      },
    ]);
    assert.equal(registry.get('bbbbbb')!.description, restored.slice(0, MAX_DESCRIPTION_BYTES));
  });
});
