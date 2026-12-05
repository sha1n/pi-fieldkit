import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  MAX_DESCRIPTION_BYTES,
  MAX_RUN_RECORD_BYTES,
  SUBAGENT_RUN_ENTRY,
  createRegistry,
  type Registry,
  type RunView,
} from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { existingFile } from './fixtures/existing-file.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');

/** The fields of a run record; restore reads these and nothing else. */
const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  'agentId',
  'type',
  'description',
  'background',
  'status',
  'sessionFile',
  'model',
  'modelProvider',
  'observedModel',
  'usage',
  'turns',
  'startedAt',
  'endedAt',
  'maxTurns',
]);
const USAGE_FIELDS: ReadonlySet<string> = new Set(['input', 'output', 'cacheRead', 'cacheWrite', 'cost']);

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

/** A registry whose restored runs resume on a stub child; `appended` holds the run records it writes. */
function harness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'run-record-measure-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  existingFile(join(sessionDir, 'child.jsonl'));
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
  return { registry, sessionDir, appended };
}

type Harness = ReturnType<typeof harness>;

function recordData(h: Harness, agentId: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId,
    type: 'general-purpose',
    description: 'A restored run',
    background: false,
    status: 'completed',
    sessionFile: join(h.sessionDir, 'child.jsonl'),
    model: 'stub/model',
    modelProvider: 'stub',
    usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: 0.5 },
    turns: 2,
    startedAt: 1_000,
    endedAt: 2_000,
    maxTurns: 9,
    ...data,
  };
}

const entryOf = (data: unknown) => ({ type: 'custom', customType: SUBAGENT_RUN_ENTRY, data });

/** Asserts `view` holds the known fields of `recordData(h, agentId)` and nothing of an unknown field. */
function assertRestoredFromKnownFields(h: Harness, view: RunView | undefined, agentId: string): void {
  assert.ok(view, `${agentId} is restored`);
  assert.equal(view.agentId, agentId);
  assert.equal(view.type, 'general-purpose');
  assert.equal(view.description, 'A restored run');
  assert.equal(view.state, 'completed');
  assert.equal(view.sessionFile, join(h.sessionDir, 'child.jsonl'));
  assert.equal(view.model, 'stub/model');
  assert.deepEqual(view.usage, { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: 0.5 });
  assert.equal(view.turns, 2);
  assert.equal(view.startedAt, 1_000);
  assert.equal(view.endedAt, 2_000);
  assert.equal(Object.hasOwn(view, 'extra'), false, 'the unknown field is not retained');
}

/** `{"a": {"a": ... {} }}` nested `depth` levels, built without recursion. */
function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
}

function nestedArray(depth: number): unknown {
  let value: unknown = [];
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

function wide(keys: number): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (let i = 0; i < keys; i++) value[`k${i}`] = i;
  return value;
}

/** Unknown field values of every shape, each serializing far over MAX_RUN_RECORD_BYTES or nested past any stack. */
const UNKNOWN_SHAPES: readonly (readonly [string, () => unknown])[] = [
  ['a 1 MiB string', () => 'x'.repeat(1024 * 1024)],
  ['an object with 200 000 keys', () => wide(200_000)],
  ['an object nested 100 000 deep', () => nested(100_000)],
  ['an array nested 100 000 deep', () => nestedArray(100_000)],
  ['an array of 1 000 000 elements', () => new Array(1_000_000).fill('element')],
];

/** Every proxy trap; `touched` records each one invoked, with its key where it has one. */
function recordingHandler<T extends object>(touched: string[], overrides: ProxyHandler<T> = {}): ProxyHandler<T> {
  const note = (trap: string, key?: PropertyKey) => touched.push(key === undefined ? trap : `${trap} ${String(key)}`);
  return {
    get: (target, key, receiver) => {
      note('get', key);
      return Reflect.get(target, key, receiver);
    },
    has: (target, key) => {
      note('has', key);
      return Reflect.has(target, key);
    },
    ownKeys: (target) => {
      note('ownKeys');
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor: (target, key) => {
      note('getOwnPropertyDescriptor', key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
    getPrototypeOf: (target) => {
      note('getPrototypeOf');
      return Reflect.getPrototypeOf(target);
    },
    setPrototypeOf: (target, proto) => {
      note('setPrototypeOf');
      return Reflect.setPrototypeOf(target, proto);
    },
    isExtensible: (target) => {
      note('isExtensible');
      return Reflect.isExtensible(target);
    },
    preventExtensions: (target) => {
      note('preventExtensions');
      return Reflect.preventExtensions(target);
    },
    defineProperty: (target, key, descriptor) => {
      note('defineProperty', key);
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty: (target, key) => {
      note('deleteProperty', key);
      return Reflect.deleteProperty(target, key);
    },
    set: (target, key, value, receiver) => {
      note('set', key);
      return Reflect.set(target, key, value, receiver);
    },
    ...overrides,
  };
}

/** Runs `fn` while recording the length of every string `JSON.stringify` returns. */
function stringifiedLengths(fn: () => void): number[] {
  const lengths: number[] = [];
  const original = JSON.stringify;
  JSON.stringify = function (this: unknown, ...args: Parameters<typeof JSON.stringify>) {
    const result = original.apply(this, args);
    if (typeof result === 'string') lengths.push(result.length);
    return result;
  } as typeof JSON.stringify;
  try {
    fn();
  } finally {
    JSON.stringify = original;
  }
  return lengths;
}

describe('a restored run record with an unknown field', () => {
  for (const [label, make] of UNKNOWN_SHAPES) {
    it(`is restored from its known fields when the unknown field is ${label}`, () => {
      const h = harness();
      const entries = [entryOf(recordData(h, 'extra1', { extra: make() })), entryOf(recordData(h, 'valid2'))];
      assert.doesNotThrow(() => h.registry.restore(entries));
      assert.deepEqual(
        h.registry.list().map((view) => view.agentId),
        ['extra1', 'valid2'],
      );
      assertRestoredFromKnownFields(h, h.registry.get('extra1'), 'extra1');
    });
  }

  for (const [label, target] of [
    ['an object', () => ({ a: 1 })],
    ['an array', () => [1, 2, 3]],
  ] as const) {
    it(`is restored without touching the unknown field when it is ${label}`, () => {
      const h = harness();
      const touched: string[] = [];
      h.registry.restore([entryOf(recordData(h, 'extra1', { extra: new Proxy<object>(target(), recordingHandler(touched)) }))]);
      assertRestoredFromKnownFields(h, h.registry.get('extra1'), 'extra1');
      assert.deepEqual(touched, [], 'the unknown field was never read, enumerated or inspected');
    });
  }

  it('is restored without serializing the record or the unknown field whole', () => {
    const h = harness();
    const lengths = stringifiedLengths(() =>
      h.registry.restore([entryOf(recordData(h, 'extra1', { extra: 'x'.repeat(16 * 1024 * 1024) }))]),
    );
    assertRestoredFromKnownFields(h, h.registry.get('extra1'), 'extra1');
    const longest = Math.max(0, ...lengths);
    assert.ok(longest <= MAX_RUN_RECORD_BYTES, `JSON.stringify produced a string of ${longest} characters`);
  });

  it('is absent from every record written after the run resumes', async () => {
    const h = harness();
    const touched: string[] = [];
    const extra = new Proxy<object>({ a: 1 }, recordingHandler(touched));
    h.registry.restore([entryOf(recordData(h, 'extra1', { extra, padding: 'x'.repeat(1024 * 1024) }))]);
    await h.registry.sendMessage('extra1', 'more');
    await h.registry.wait('extra1');
    assert.ok(h.appended.length > 0, 'records were written');
    for (const record of h.appended) {
      assert.equal(record.agentId, 'extra1');
      for (const key of Object.keys(record)) assert.ok(KNOWN_FIELDS.has(key), `a written record holds only known fields, not ${key}`);
    }
    assert.deepEqual(touched, [], 'the unknown field was never read, enumerated or inspected');
  });
});

describe('a restored run record that cannot be enumerated', () => {
  it('is restored from its known fields, read by name alone', () => {
    const h = harness();
    const touched: string[] = [];
    const data = new Proxy(
      recordData(h, 'proxy1', { extra: 'unknown' }),
      recordingHandler(touched, {
        ownKeys: () => {
          throw new Error('the record was enumerated');
        },
      }),
    );
    assert.doesNotThrow(() => h.registry.restore([entryOf(data)]));
    assertRestoredFromKnownFields(h, h.registry.get('proxy1'), 'proxy1');
    for (const access of touched) {
      const key = access.split(' ')[1];
      assert.ok(key !== undefined && KNOWN_FIELDS.has(key), `restore touched the record only through known fields, not "${access}"`);
    }
  });
});

describe('the usage of a restored run record', () => {
  it('is read from its five counters by name alone, ignoring its other members', () => {
    const h = harness();
    const touched: string[] = [];
    const usage = new Proxy(
      { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: 0.5, extra: wide(200_000) },
      recordingHandler(touched, {
        ownKeys: () => {
          throw new Error('the usage was enumerated');
        },
      }),
    );
    assert.doesNotThrow(() => h.registry.restore([entryOf(recordData(h, 'usage1', { usage }))]));
    assertRestoredFromKnownFields(h, h.registry.get('usage1'), 'usage1');
    for (const access of touched) {
      const key = access.split(' ')[1];
      assert.ok(key !== undefined && USAGE_FIELDS.has(key), `restore touched the usage only through its counters, not "${access}"`);
    }
  });

  for (const [label, usage] of [
    ['an array of 1 000 000 elements', () => new Array(1_000_000).fill(1)],
    ['a 1 MiB string', () => 'x'.repeat(1024 * 1024)],
  ] as const) {
    it(`is all zeros, keeping the record, when it is ${label}`, () => {
      const h = harness();
      h.registry.restore([entryOf(recordData(h, 'usage1', { usage: usage() }))]);
      assert.deepEqual(h.registry.get('usage1')?.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
    });
  }
});

describe('a known field of a restored run record at megabytes', () => {
  const huge = 'x'.repeat(4 * 1024 * 1024);

  it(`cuts the description to ${MAX_DESCRIPTION_BYTES} bytes, keeping the record`, () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, 'big001', { description: huge }))]);
    assert.equal(h.registry.get('big001')?.description, huge.slice(0, MAX_DESCRIPTION_BYTES));
  });

  it('drops the session file, keeping the record', () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, 'big001', { sessionFile: join(h.sessionDir, `${huge}.jsonl`) }))]);
    const view = h.registry.get('big001');
    assert.ok(view, 'the record is kept');
    assert.equal(view.sessionFile, undefined);
  });

  it('drops the model and its provider, keeping the record', () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, 'big001', { model: huge }))]);
    const view = h.registry.get('big001');
    assert.ok(view, 'the record is kept');
    assert.equal(view.model, undefined);
  });

  it('drops the record for an agent id or a type of megabytes', () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, huge)), entryOf(recordData(h, 'big002', { type: huge }))]);
    assert.deepEqual(h.registry.list(), []);
  });
});
