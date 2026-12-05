import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { MAX_OUTPUT_BYTES } from '../../extensions/subagents/output.ts';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import { createRun, type ChildLaunch, type LaunchInput, type Run } from '../../extensions/subagents/run.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'registry-memory-retention-'));
  tempDirs.push(dir);
  return dir;
}

/** Runs the stub child with STUB_OPTIONS per run type; `throwing` types fail to resolve. */
function harness(childOptions: Record<string, Record<string, unknown>> = {}, throwing: string[] = []) {
  const dir = tempDir();
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: ({ agentId, type }) => {
      if (throwing.includes(type)) throw new Error(`cannot resolve ${type}`);
      return {
        systemPrompt: 'test\n',
        buildLaunch: (): ChildLaunch => ({
          command: process.execPath,
          args: [STUB, '--scenario', 'normal'],
          cwd: import.meta.dirname,
          env: {
            ...process.env,
            STUB_OPTIONS: JSON.stringify({ sessionFile: `/s/${agentId}.jsonl`, ...childOptions[type] }),
          },
        }),
      };
    },
    runDefaults: {
      systemPromptDir: dir,
      sessionDir: '/s',
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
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

async function retainedBytes(build: () => unknown): Promise<number> {
  for (let i = 0; i < 3; i++) gc();
  const before = getHeapStatistics().used_heap_size;
  const kept = build();
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
  const retained = getHeapStatistics().used_heap_size - before;
  assert.ok(kept !== undefined);
  return retained;
}

const BIG = 40 * 1024 * 1024;
/** A flat heap string; `repeat` alone builds a small tree of shared parts. */
const bigText = () => Array.from({ length: BIG / 1024 }, (_, i) => `${i}`.padEnd(1024, 'p')).join('');

function idleRun(overrides: Partial<Parameters<typeof createRun>[0]> = {}): Run {
  return createRun({
    agentId: 'abcdef',
    type: 'test',
    description: 'test',
    prompt: '',
    systemPrompt: '',
    systemPromptDir: tempDir(),
    sessionDir: '/sessions',
    buildLaunch: (_input: LaunchInput) => {
      throw new Error('never launched');
    },
    queueResumes: true,
    ...overrides,
  });
}

describe('a run cancelled while queued keeps no prompt', () => {
  it('drops the prompt of a run stopped before it started', async () => {
    const retained = await retainedBytes(() => {
      const run = idleRun({ prompt: bigText() });
      void run.stop('cancelled');
      assert.equal(run.state, 'stopped');
      return run;
    });
    assert.ok(retained < BIG / 4, `retained ${retained} bytes`);
  });

  it('drops the message of a resume stopped while queued', async () => {
    const retained = await retainedBytes(() => {
      const run = idleRun({ restored: { state: 'completed', sessionFile: '/sessions/abcdef.jsonl' } });
      run.sendMessage(bigText()).catch(() => {});
      assert.equal(run.state, 'queued');
      void run.stop('cancelled');
      assert.equal(run.state, 'stopped');
      return run;
    });
    assert.ok(retained < BIG / 4, `retained ${retained} bytes`);
  });
});

describe('terminal reasons are bounded', () => {
  it('bounds the reason of a run that failed with a huge error message', async () => {
    const registry = harness({ failing: { stopReason: 'error', errorMessage: 'E', errorMessageRepeat: 5 * MAX_OUTPUT_BYTES } });
    const view = registry.start({ type: 'failing', description: 'fails', prompt: 'p' });
    const outcome = await registry.wait(view.agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'failed');
    assert.ok(Buffer.byteLength(outcome.summary.reason ?? '') <= MAX_OUTPUT_BYTES);
    assert.ok((outcome.summary.reason ?? '').startsWith('EEEE'));
    assert.ok(Buffer.byteLength(registry.get(view.agentId)!.reason ?? '') <= MAX_OUTPUT_BYTES);
  });
});

describe('a restored run whose child cannot be resolved', () => {
  it('throws from resume and leaves the run as it was', () => {
    const registry = harness({}, ['gone']);
    registry.restore([
      {
        type: 'custom',
        customType: SUBAGENT_RUN_ENTRY,
        data: { agentId: 'aaaaaa', type: 'gone', description: 'd', status: 'completed', sessionFile: '/s/aaaaaa.jsonl', turns: 1 },
      },
    ]);
    assert.throws(() => registry.resume('aaaaaa', 'again', { background: false }), /cannot resolve gone/);
    assert.equal(registry.get('aaaaaa')?.state, 'completed');
  });
});

describe('stderr written while the child closes', () => {
  it('is in the terminal summary', async () => {
    const registry = harness({ late: { stderrOnStdinClose: 'LATE STDERR\n' } });
    const view = registry.start({ type: 'late', description: 'late stderr', prompt: 'p' });
    const outcome = await registry.wait(view.agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'completed');
    assert.match(outcome.summary.stderrTail ?? '', /LATE STDERR/);
  });
});

describe('events before the prompt is accepted', () => {
  it('go to the bounded transcript rather than a startup queue, and the run still settles', async () => {
    const registry = harness({ slow: { responseDelayMs: 300, finalText: 'early answer' } });
    const view = registry.start({ type: 'slow', description: 'slow accept', prompt: 'p' });
    const deadline = Date.now() + 3_000;
    while (registry.get(view.agentId)!.transcript.messages.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(registry.get(view.agentId)!.state, 'starting');
    assert.ok(registry.get(view.agentId)!.transcript.messages.length > 0);
    const outcome = await registry.wait(view.agentId);
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind !== 'terminal') return;
    assert.equal(outcome.summary.status, 'completed');
    assert.equal(outcome.summary.finalText, 'early answer');
  });
});
