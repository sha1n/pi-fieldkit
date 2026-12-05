import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_RUN_RECORD_BYTES, SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');

const spawned: ChildProcess[] = [];
const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const child of spawned) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A registry whose runs start a stub child; `appended` holds the run records it writes. */
function harness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'persisted-model-bounds-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  const appended: Record<string, unknown>[] = [];
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (): ChildLaunch => ({
        command: process.execPath,
        args: [STUB],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_OPTIONS: '{}' },
      }),
    }),
    runDefaults: {
      spawn: asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
        const proc = nodeSpawn(cmd, args, spawnOptions);
        spawned.push(proc);
        return proc;
      }),
      systemPromptDir: sessionDir,
      sessionDir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: (customType, data) => {
      if (customType === SUBAGENT_RUN_ENTRY) appended.push({ ...data });
    },
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, appended };
}

/** Starts a run with `model` and `modelProvider`, waits for it to end, and returns the records written for it. */
async function persistedRecords(model: string, modelProvider?: string): Promise<Record<string, unknown>[]> {
  const h = harness();
  const view = h.registry.start({ type: 'general-purpose', description: 'model bounds', prompt: 'p', model, modelProvider });
  await h.registry.wait(view.agentId, { untilTerminal: true });
  const records = h.appended.filter((record) => record.agentId === view.agentId);
  assert.ok(records.length > 0, 'the run record is still appended');
  return records;
}

function assertNoModel(records: Record<string, unknown>[]): void {
  for (const record of records) {
    assert.equal(record.model, undefined, 'the record carries no model');
    assert.equal(record.modelProvider, undefined, 'the record carries no provider');
  }
}

const VALID_256 = `p/${'m'.repeat(254)}`;

const INVALID_MODELS: readonly (readonly [string, string])[] = [
  ['1 MiB long', 'x'.repeat(1024 * 1024)],
  ['257 characters long', 'm'.repeat(257)],
  ['led by "-"', '-model'],
  ['split by a newline', 'stub/mo\ndel'],
];

describe('the model in a persisted run record', () => {
  for (const [label, model] of INVALID_MODELS) {
    it(`is dropped with its provider when the model is ${label}, keeping the record`, async () => {
      assertNoModel(await persistedRecords(model, 'stub'));
    });

    it(`is dropped with the model when the provider is ${label}, keeping the record`, async () => {
      assertNoModel(await persistedRecords('stub/model', model));
    });
  }

  it('is kept at 256 characters, with its provider', async () => {
    const provider = 'q'.repeat(256);
    for (const record of await persistedRecords(VALID_256, provider)) {
      assert.equal(record.model, VALID_256);
      assert.equal(record.modelProvider, provider);
    }
  });

  it('is kept without a provider', async () => {
    for (const record of await persistedRecords('stub/model')) {
      assert.equal(record.model, 'stub/model');
      assert.equal(record.modelProvider, undefined);
    }
  });

  it('is never serialized whole when it is megabytes long', async () => {
    const h = harness();
    const lengths: number[] = [];
    const original = JSON.stringify;
    JSON.stringify = function (this: unknown, ...args: Parameters<typeof JSON.stringify>) {
      const result = original.apply(this, args);
      if (typeof result === 'string') lengths.push(result.length);
      return result;
    } as typeof JSON.stringify;
    try {
      const view = h.registry.start({
        type: 'general-purpose',
        description: 'model bounds',
        prompt: 'p',
        model: 'x'.repeat(16 * 1024 * 1024),
      });
      await h.registry.wait(view.agentId, { untilTerminal: true });
    } finally {
      JSON.stringify = original;
    }
    const longest = Math.max(0, ...lengths);
    assert.ok(longest <= MAX_RUN_RECORD_BYTES, `JSON.stringify produced a string of ${longest} characters`);
    assert.ok(h.appended.length > 0, 'the run record is still appended');
  });
});
