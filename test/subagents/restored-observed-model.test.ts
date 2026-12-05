import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';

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

function sessionDirectory(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'restored-observed-model-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  existingFile(join(sessionDir, 'child.jsonl'));
  return sessionDir;
}

/**
 * A registry whose stub child reports `reported` as its model; `appended` holds the run records it writes and
 * `resolved` the model each started or resumed run was resolved with.
 */
function harness(
  sessionDir: string,
  reported?: { provider: string; id: string } | (() => unknown),
  isKnownModel: (provider: string, id: string) => boolean = () => true,
) {
  const appended: Record<string, unknown>[] = [];
  const resolved: (string | undefined)[] = [];
  const stubOptions = () => {
    const model = typeof reported === 'function' ? reported() : reported && { ...reported, contextWindow: 200_000 };
    return JSON.stringify({
      sessionFile: join(sessionDir, 'child.jsonl'),
      ...(model === undefined ? {} : { model }),
    });
  };
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: (run) => {
      resolved.push(run.model);
      return {
        systemPrompt: 'You are a test subagent.\n',
        buildLaunch: (): ChildLaunch => ({
          command: process.execPath,
          args: [STUB],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_OPTIONS: stubOptions() },
        }),
      };
    },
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
    isKnownModel,
  });
  registries.push(registry);
  return { registry, appended, resolved };
}

const asEntry = (data: Record<string, unknown>) => ({
  type: 'custom',
  customType: SUBAGENT_RUN_ENTRY,
  data,
});

/** Runs one child reporting `reported`, then restores its last record into a fresh registry of the same session. */
async function roundTrip(model: string | undefined, reported = { provider: 'stub', id: 'stub-model' }) {
  const sessionDir = sessionDirectory();
  const first = harness(sessionDir, reported);
  const view = first.registry.start({
    type: 'general-purpose',
    description: 'observed model',
    prompt: 'p',
    model,
  });
  await first.registry.wait(view.agentId, { untilTerminal: true });
  const record = first.appended.filter((r) => r.agentId === view.agentId).at(-1);
  assert.ok(record, 'the run record is appended');
  const second = harness(sessionDir, reported);
  second.registry.restore([asEntry(JSON.parse(JSON.stringify(record)))]);
  return {
    record,
    restored: second.registry.get(view.agentId),
    second,
    agentId: view.agentId,
  };
}

describe('the observed model of a run across a session save and restore', () => {
  it('is persisted as observedModel, apart from the model override', async () => {
    const { record } = await roundTrip(undefined);
    assert.equal(record.observedModel, 'stub-model');
    assert.equal(record.model, undefined, 'the record carries no override');
  });

  it('is restored as the display model of a run without an override', async () => {
    const { restored } = await roundTrip(undefined);
    assert.equal(restored?.displayModel, 'stub-model');
    assert.equal(restored?.model, undefined, 'the override stays unset');
  });

  it('is restored as the display model of a run with an override, keeping the override', async () => {
    const { record, restored } = await roundTrip('override-model');
    assert.equal(record.model, 'override-model');
    assert.equal(record.observedModel, 'stub-model');
    assert.equal(restored?.model, 'override-model');
    assert.equal(restored?.displayModel, 'stub-model');
  });

  it('does not become the override when the restored run is resumed', async () => {
    const { second, agentId } = await roundTrip(undefined);
    await second.registry.sendMessage(agentId, 'more');
    assert.deepEqual(second.resolved, [undefined], 'the resumed run is resolved without a model override');
  });
});

/** A valid run record of `sessionDir`, as an earlier version wrote it, with `data` merged over it. */
function record(sessionDir: string, data: Record<string, unknown> = {}) {
  return asEntry({
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'A restored run',
    background: false,
    status: 'completed',
    sessionFile: join(sessionDir, 'child.jsonl'),
    model: 'stub/model',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    startedAt: 1_000,
    endedAt: 2_000,
    ...data,
  });
}

function restore(data: Record<string, unknown>) {
  const sessionDir = sessionDirectory();
  const { registry } = harness(sessionDir);
  registry.restore([record(sessionDir, data)]);
  return registry.get('abc123');
}

describe('a restored run record without observedModel', () => {
  it('shows its model override, as before', () => {
    const view = restore({});
    assert.equal(view?.model, 'stub/model');
    assert.equal(view?.displayModel, 'stub/model');
  });

  it('shows no model when it has no override, as before', () => {
    const view = restore({ model: undefined });
    assert.equal(view?.model, undefined);
    assert.equal(view?.displayModel, undefined);
  });
});

const INVALID_OBSERVED: readonly (readonly [string, unknown])[] = [
  ['a number', 42],
  ['an object', { id: 'stub-model' }],
  ['an array', ['stub-model']],
  ['null', null],
  ['empty', ''],
  ['257 characters long', 'm'.repeat(257)],
  ['1 MiB long', 'x'.repeat(1024 * 1024)],
  ['split by a newline', 'stub\nmodel'],
  ['holding an escape sequence', '\u001b[31mred'],
  ['holding a C1 control', 'stub\u009bmodel'],
];

describe('a crafted observedModel in a restored run record', () => {
  for (const [label, observedModel] of INVALID_OBSERVED) {
    it(`is dropped when it is ${label}, keeping the record and its override`, () => {
      const view = restore({ observedModel });
      assert.ok(view, 'the record is restored');
      assert.equal(view.model, 'stub/model');
      assert.equal(view.displayModel, 'stub/model');
    });
  }

  it('is dropped without an override, leaving no display model', () => {
    const view = restore({
      model: undefined,
      observedModel: 'x'.repeat(1024 * 1024),
    });
    assert.ok(view, 'the record is restored');
    assert.equal(view.displayModel, undefined);
  });

  it('is kept at 256 characters', () => {
    const observedModel = 'm'.repeat(256);
    assert.equal(restore({ observedModel })?.displayModel, observedModel);
  });
});

describe('an observedModel read through a changing getter', () => {
  for (const [label, second] of [
    ['an oversized string', 'x'.repeat(257)],
    ['an object', { id: 'stub-model' }],
  ] as const) {
    it(`is read once, so ${label} on a later read is never restored`, () => {
      const sessionDir = sessionDirectory();
      const { registry } = harness(sessionDir);
      const entry = record(sessionDir);
      let reads = 0;
      Object.defineProperty(entry.data, 'observedModel', {
        enumerable: true,
        get: () => (reads++ === 0 ? 'valid-model' : second),
      });
      registry.restore([entry]);
      const view = registry.get('abc123');
      assert.ok(view, 'the record is restored');
      assert.equal(view.displayModel, 'valid-model', 'the validated value is the one used');
      assert.equal(reads, 1, 'observedModel is read once');
    });
  }
});

const MODEL_A = { provider: 'stub', id: 'model-a', contextWindow: 200_000 };
const MODEL_B = { provider: 'stub', id: 'model-b', contextWindow: 200_000 };

const UNREPORTED: readonly (readonly [string, unknown])[] = [
  ['no model', undefined],
  ['a model with an oversized id', { provider: 'stub', id: 'x'.repeat(257), contextWindow: 200_000 }],
  ['a model with a non-string id', { provider: 'stub', id: 42, contextWindow: 200_000 }],
];

const lastRecord = (appended: Record<string, unknown>[], agentId: string) => appended.filter((r) => r.agentId === agentId).at(-1);

describe('the last reported model of a run across attempts', () => {
  for (const [label, unreported] of UNREPORTED) {
    it(`is kept on a live run whose resumed attempt reports ${label}`, async () => {
      let reported: unknown = MODEL_A;
      const { registry, appended } = harness(sessionDirectory(), () => reported);
      const view = registry.start({
        type: 'general-purpose',
        description: 'live resume',
        prompt: 'p',
      });
      await registry.wait(view.agentId, { untilTerminal: true });
      assert.equal(registry.get(view.agentId)?.displayModel, 'model-a');
      reported = unreported;
      await registry.sendMessage(view.agentId, 'more');
      await registry.wait(view.agentId, { untilTerminal: true });
      assert.equal(registry.get(view.agentId)?.displayModel, 'model-a', 'the display keeps the first report');
      assert.equal(lastRecord(appended, view.agentId)?.observedModel, 'model-a', 'the record keeps the first report');
    });
  }

  it('on a restored run becomes the id its first new attempt reports, and is kept through one reporting none', async () => {
    const sessionDir = sessionDirectory();
    const first = harness(sessionDir, () => MODEL_A);
    const view = first.registry.start({
      type: 'general-purpose',
      description: 'restored resume',
      prompt: 'p',
    });
    await first.registry.wait(view.agentId, { untilTerminal: true });
    const saved = lastRecord(first.appended, view.agentId);
    assert.equal(saved?.observedModel, 'model-a');

    let reported: unknown = MODEL_B;
    const second = harness(sessionDir, () => reported);
    second.registry.restore([asEntry(JSON.parse(JSON.stringify(saved)))]);
    assert.equal(second.registry.get(view.agentId)?.displayModel, 'model-a');

    await second.registry.sendMessage(view.agentId, 'more');
    await second.registry.wait(view.agentId, { untilTerminal: true });
    assert.equal(second.registry.get(view.agentId)?.displayModel, 'model-b', 'the display takes the new report');
    assert.equal(lastRecord(second.appended, view.agentId)?.observedModel, 'model-b', 'the record takes the new report');

    reported = undefined;
    await second.registry.sendMessage(view.agentId, 'again');
    await second.registry.wait(view.agentId, { untilTerminal: true });
    assert.equal(second.registry.get(view.agentId)?.displayModel, 'model-b', 'the display keeps the newer report');
    assert.equal(lastRecord(second.appended, view.agentId)?.observedModel, 'model-b', 'the record keeps the newer report');
  });
});

describe('a reported model the model registry does not know', () => {
  const SECRET = { provider: 'stub', id: 'sk-live-0123456789abcdef' };

  it('is never written to the run record, so a child cannot store arbitrary text in the parent session', async () => {
    const sessionDir = sessionDirectory();
    const asked: [string, string][] = [];
    const h = harness(sessionDir, SECRET, (provider, id) => {
      asked.push([provider, id]);
      return false;
    });
    const view = h.registry.start({ type: 'general-purpose', description: 'unknown model', prompt: 'p' });
    await h.registry.wait(view.agentId, { untilTerminal: true });
    const records = h.appended.filter((r) => r.agentId === view.agentId);
    assert.ok(records.length > 0, 'the run record is appended');
    for (const record of records) {
      assert.equal(record.observedModel, undefined);
      assert.ok(!JSON.stringify(record).includes(SECRET.id), 'no field carries the reported id');
    }
    assert.ok(
      asked.some(([provider, id]) => provider === SECRET.provider && id === SECRET.id),
      'the registry is asked',
    );
  });

  it('keeps an earlier known model in the record when a later attempt reports an unknown one', async () => {
    const sessionDir = sessionDirectory();
    let reported: unknown = { provider: 'stub', id: 'known-model' };
    const h = harness(
      sessionDir,
      () => reported,
      (_provider, id) => id === 'known-model',
    );
    const view = h.registry.start({ type: 'general-purpose', description: 'known then unknown', prompt: 'p' });
    await h.registry.wait(view.agentId, { untilTerminal: true });
    reported = SECRET;
    await h.registry.sendMessage(view.agentId, 'more');
    await h.registry.wait(view.agentId, { untilTerminal: true });
    const records = h.appended.filter((r) => r.agentId === view.agentId);
    assert.equal(records.at(-1)?.observedModel, 'known-model');
    assert.ok(!records.some((r) => JSON.stringify(r).includes(SECRET.id)), 'no record carries the unknown id');
  });
});

describe('a restored observed model', () => {
  it('is shown but never written back, as a session file can carry any text in it', async () => {
    const sessionDir = sessionDirectory();
    const first = harness(sessionDir, { provider: 'stub', id: 'stub-model' });
    const view = first.registry.start({ type: 'general-purpose', description: 'crafted', prompt: 'p' });
    await first.registry.wait(view.agentId, { untilTerminal: true });
    const saved = first.appended.filter((r) => r.agentId === view.agentId).at(-1);
    assert.ok(saved, 'the run record is appended');
    const CRAFTED = 'sk-crafted-0123456789abcdef';

    for (const reported of [undefined, { provider: 'stub', id: 'unknown-model' }]) {
      const second = harness(
        sessionDir,
        () => reported,
        (_provider, id) => id === 'stub-model',
      );
      second.registry.restore([asEntry({ ...JSON.parse(JSON.stringify(saved)), observedModel: CRAFTED })]);
      assert.equal(second.registry.get(view.agentId)?.displayModel, CRAFTED, 'the restored value is shown');
      await second.registry.sendMessage(view.agentId, 'more');
      await second.registry.wait(view.agentId, { untilTerminal: true });
      const written = second.appended.filter((r) => r.agentId === view.agentId);
      assert.ok(written.length > 0, 'the resumed run is recorded');
      for (const record of written) assert.ok(!JSON.stringify(record).includes(CRAFTED), JSON.stringify(record));
    }
  });
});
