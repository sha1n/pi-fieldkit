import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import * as registryModule from '../../extensions/subagents/registry.ts';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch } from '../../extensions/subagents/run.ts';
import { asSpawn } from './fixtures/fake-child.ts';

const STUB = join(import.meta.dirname, 'fixtures', 'stub-child.mjs');
const MAX_SESSION_FILE_BYTES = 4096;
const MAX_TYPE_CHARS = 64;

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

/** The exported cap on the serialized size of one run record, asserted to exist. */
function maxRunRecordBytes(): number {
  const value = (registryModule as Record<string, unknown>).MAX_RUN_RECORD_BYTES;
  assert.equal(typeof value, 'number', 'registry.ts exports MAX_RUN_RECORD_BYTES');
  assert.ok(Number.isSafeInteger(value) && (value as number) > 0);
  return value as number;
}

const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** A registry whose child sessions live in `sessionDir`; its children report `reportedSessionFile` from `get_state`. */
function harness(reportedSessionFile?: (sessionDir: string) => string) {
  const root = mkdtempSync(join(tmpdir(), 'run-record-size-'));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', 'main-session-id', 'subagents');
  const appended: unknown[] = [];
  const stubOptions = JSON.stringify(reportedSessionFile ? { sessionFile: reportedSessionFile(sessionDir) } : {});
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (): ChildLaunch => ({
        command: process.execPath,
        args: [STUB],
        cwd: import.meta.dirname,
        env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: stubOptions },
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
      if (customType === SUBAGENT_RUN_ENTRY) appended.push(data);
    },
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, sessionDir, appended };
}

type Harness = ReturnType<typeof harness>;

function recordData(h: Harness, data: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentId: 'abc123',
    type: 'general-purpose',
    description: 'A restored run',
    background: false,
    status: 'completed',
    sessionFile: join(h.sessionDir, 'child.jsonl'),
    model: 'stub/model',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    startedAt: 1_000,
    endedAt: 2_000,
    ...data,
  };
}

const entryOf = (data: Record<string, unknown>) => ({ type: 'custom', customType: SUBAGENT_RUN_ENTRY, data });

/** A path below `sessionDir` of exactly `bytes` UTF-8 bytes, named with `unit` repeated. */
function sessionFileOfBytes(sessionDir: string, bytes: number, unit = 'a'): string {
  const prefix = join(sessionDir, 'x');
  const suffix = '.jsonl';
  const room = bytes - Buffer.byteLength(prefix + suffix);
  const unitBytes = Buffer.byteLength(unit);
  assert.ok(room >= 0 && room % unitBytes === 0, 'the session directory leaves room for the name');
  const file = prefix + unit.repeat(room / unitBytes) + suffix;
  assert.equal(Buffer.byteLength(file), bytes);
  return file;
}

describe('the type of a restored run record', () => {
  it(`is kept at ${MAX_TYPE_CHARS} characters`, () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, { type: 'a'.repeat(MAX_TYPE_CHARS) }))]);
    assert.equal(h.registry.get('abc123')?.type, 'a'.repeat(MAX_TYPE_CHARS));
  });

  it(`drops the record at ${MAX_TYPE_CHARS + 1} characters`, () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, { type: 'a'.repeat(MAX_TYPE_CHARS + 1) }))]);
    assert.deepEqual(h.registry.list(), []);
  });

  it('drops the record for a type of megabytes', () => {
    const h = harness();
    h.registry.restore([entryOf(recordData(h, { type: 'a'.repeat(4 * 1024 * 1024) }))]);
    assert.deepEqual(h.registry.list(), []);
  });
});

describe('the session file of a restored run record', () => {
  it(`is kept at ${MAX_SESSION_FILE_BYTES} bytes`, () => {
    const h = harness();
    const file = sessionFileOfBytes(h.sessionDir, MAX_SESSION_FILE_BYTES);
    h.registry.restore([entryOf(recordData(h, { sessionFile: file }))]);
    assert.equal(h.registry.get('abc123')?.sessionFile, file);
  });

  for (const [label, unit] of [
    ['ASCII', 'a'],
    ['two-byte UTF-8', 'é'],
  ] as const) {
    it(`is dropped over ${MAX_SESSION_FILE_BYTES} bytes (${label}), keeping the record`, () => {
      const h = harness();
      const file = sessionFileOfBytes(h.sessionDir, MAX_SESSION_FILE_BYTES + Buffer.byteLength(unit), unit);
      h.registry.restore([entryOf(recordData(h, { sessionFile: file }))]);
      const view = h.registry.get('abc123');
      assert.ok(view, 'the record is kept');
      assert.equal(view.sessionFile, undefined);
    });
  }
});

describe('the serialized size of a restored run record, which restore does not measure', () => {
  /** The record padded with an extra field to exactly `bytes` serialized bytes. */
  function paddedTo(h: Harness, bytes: number): Record<string, unknown> {
    const base = recordData(h, { padding: '' });
    const room = bytes - serializedBytes(base);
    assert.ok(room >= 0, 'MAX_RUN_RECORD_BYTES admits an ordinary record');
    const data = { ...base, padding: 'x'.repeat(room) };
    assert.equal(serializedBytes(data), bytes);
    return data;
  }

  it('admits a record with every field at its own cap', () => {
    const max = maxRunRecordBytes();
    const h = harness();
    const data = recordData(h, {
      agentId: 'a'.repeat(64),
      type: 'a'.repeat(MAX_TYPE_CHARS),
      description: 'd'.repeat(registryModule.MAX_DESCRIPTION_BYTES),
      sessionFile: sessionFileOfBytes(h.sessionDir, MAX_SESSION_FILE_BYTES),
      model: 'm'.repeat(256),
      modelProvider: 'p'.repeat(256),
      maxTurns: Number.MAX_SAFE_INTEGER,
      turns: Number.MAX_SAFE_INTEGER,
      startedAt: Number.MAX_SAFE_INTEGER,
      endedAt: Number.MAX_SAFE_INTEGER,
    });
    assert.ok(serializedBytes(data) <= max, `a record of ${serializedBytes(data)} bytes fits in ${max}`);
    h.registry.restore([entryOf(data)]);
    assert.equal(h.registry.get('a'.repeat(64))?.sessionFile, data.sessionFile);
  });

  it('restores a record of exactly MAX_RUN_RECORD_BYTES', () => {
    const max = maxRunRecordBytes();
    const h = harness();
    h.registry.restore([entryOf(paddedTo(h, max))]);
    assert.deepEqual(
      h.registry.list().map((view) => view.agentId),
      ['abc123'],
    );
  });

  it('restores a record padded over MAX_RUN_RECORD_BYTES with an unknown field from its known fields', () => {
    const max = maxRunRecordBytes();
    const h = harness();
    h.registry.restore([entryOf(paddedTo(h, max + 1))]);
    assert.deepEqual(
      h.registry.list().map((view) => view.agentId),
      ['abc123'],
    );
    assert.equal(Object.hasOwn(h.registry.get('abc123')!, 'padding'), false);
  });
});

describe('the run records the registry writes', () => {
  it('stay within MAX_RUN_RECORD_BYTES when the child reports a session file far over it', async () => {
    const max = maxRunRecordBytes();
    // Within Linux's 128 KiB cap on one environment variable, which carries it to the stub child.
    const reported = (sessionDir: string) => join(sessionDir, ...Array.from({ length: 450 }, () => 'a'.repeat(200)), 'child.jsonl');
    const h = harness(reported);
    assert.ok(Buffer.byteLength(reported(h.sessionDir)) > max, 'the reported session file is over the cap');
    const view = h.registry.start({ type: 'general-purpose', description: 'reports a long session file', prompt: 'p' });
    await h.registry.wait(view.agentId);
    assert.ok(h.appended.length > 0, 'records were written');
    for (const record of h.appended) {
      assert.ok(serializedBytes(record) <= max, `a written record of ${serializedBytes(record)} bytes fits in ${max}`);
    }
  });

  it('are written for an ordinary run, each within MAX_RUN_RECORD_BYTES', async () => {
    const max = maxRunRecordBytes();
    const h = harness((sessionDir) => join(sessionDir, 'child.jsonl'));
    const view = h.registry.start({ type: 'general-purpose', description: 'ordinary', prompt: 'p' });
    await h.registry.wait(view.agentId);
    assert.ok(h.appended.length > 0, 'records were written');
    for (const record of h.appended) assert.ok(serializedBytes(record) <= max);
  });
});
