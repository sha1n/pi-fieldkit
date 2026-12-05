import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import type { ChildLaunch, LaunchInput } from '../../extensions/subagents/run.ts';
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

interface ResolvedChild {
  agentId: string;
  type: string;
  model: string | undefined;
  modelProvider: string | undefined;
}

/**
 * A registry whose child sessions live in `sessionDir`; `withoutSessionDir` is a main session that has no
 * session file. `resolved` holds what each resumed run was resolved with, `launches` what it was launched with.
 */
function harness({ withoutSessionDir = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'restored-run-records-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  existingFile(join(sessionDir, 'child.jsonl'));
  const resolved: ResolvedChild[] = [];
  const launches: LaunchInput[] = [];
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    return proc;
  });
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: (run) => {
      resolved.push({ ...run });
      return {
        systemPrompt: 'You are a test subagent.\n',
        buildLaunch: (input: LaunchInput): ChildLaunch => {
          launches.push(input);
          return { command: process.execPath, args: [STUB], cwd: import.meta.dirname, env: { ...process.env, STUB_OPTIONS: '{}' } };
        },
      };
    },
    runDefaults: {
      spawn,
      systemPromptDir: sessionDir,
      sessionDir: withoutSessionDir ? undefined : sessionDir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, root, sessionDir, resolved, launches };
}

type Harness = ReturnType<typeof harness>;

/** A session entry holding a run record that is valid for `h` unless `data` says otherwise. */
function entry(h: Harness, data: Record<string, unknown> = {}) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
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
    },
  };
}

const show = (value: unknown) => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 40 ? `${text.slice(0, 37)}…` : text;
};

describe('a restored run record that is valid', () => {
  it('is restored with its id, type, model and session file', () => {
    const h = harness();
    h.registry.restore([entry(h)]);
    const view = h.registry.get('abc123');
    assert.equal(view?.type, 'general-purpose');
    assert.equal(view?.model, 'stub/model');
    assert.equal(view?.sessionFile, join(h.sessionDir, 'child.jsonl'));
  });

  it('is resumed on its session file, with its model and provider', async () => {
    const h = harness();
    h.registry.restore([entry(h, { modelProvider: 'stub' })]);
    await h.registry.sendMessage('abc123', 'more');
    assert.deepEqual(h.resolved, [{ agentId: 'abc123', type: 'general-purpose', model: 'stub/model', modelProvider: 'stub' }]);
    assert.equal(h.launches[0]?.resumeSessionFile, join(h.sessionDir, 'child.jsonl'));
    assert.equal(dirname(h.launches[0]!.systemPromptFile), h.sessionDir);
  });

  for (const agentId of ['a', 'abc123', 'A_b-9', 'x'.repeat(64)]) {
    it(`keeps the id ${show(agentId)}`, () => {
      const h = harness();
      h.registry.restore([entry(h, { agentId })]);
      assert.deepEqual(
        h.registry.list().map((view) => view.agentId),
        [agentId],
      );
    });
  }

  for (const type of ['general-purpose', 'explore', 'code-reviewer-2']) {
    it(`keeps the type ${show(type)}`, () => {
      const h = harness();
      h.registry.restore([entry(h, { type })]);
      assert.equal(h.registry.get('abc123')?.type, type);
    });
  }

  it('keeps a session file in a directory below the session directory', () => {
    const h = harness();
    const nested = join(h.sessionDir, 'nested', 'child.jsonl');
    h.registry.restore([entry(h, { sessionFile: nested })]);
    assert.equal(h.registry.get('abc123')?.sessionFile, nested);
  });

  it('keeps a model with a slash, a colon and dots, up to 256 characters', () => {
    const h = harness();
    const model = `provider/model-1.5:high/${'m'.repeat(256)}`.slice(0, 256);
    h.registry.restore([entry(h, { model })]);
    assert.equal(h.registry.get('abc123')?.model, model);
  });
});

describe('a restored run record whose agent id could not have been generated', () => {
  const hostile: unknown[] = [
    '',
    '..',
    '../../../x',
    'a/b',
    'a\\b',
    'a\0b',
    'a b',
    ' abc',
    'abc\n',
    'a\tb',
    'a\x1b[31mb',
    'a\x9bb',
    'a.b',
    'é',
    'x'.repeat(65),
    7,
    null,
    ['abc123'],
  ];

  for (const agentId of hostile) {
    it(`is not restored: ${show(agentId)}`, () => {
      const h = harness();
      h.registry.restore([entry(h, { agentId }), entry(h, { agentId: 'valid1' })]);
      assert.deepEqual(
        h.registry.list().map((view) => view.agentId),
        ['valid1'],
      );
    });
  }

  it('cannot be resumed, and writes no prompt file', async () => {
    const h = harness();
    h.registry.restore([entry(h, { agentId: '../../../x' })]);
    await assert.rejects(h.registry.sendMessage('../../../x', 'more'));
    assert.deepEqual(h.launches, []);
    assert.deepEqual(h.resolved, []);
  });
});

describe('a restored run record whose type is not an agent name', () => {
  const hostile: unknown[] = ['', 'General-Purpose', 'my agent', 'a/b', '../explore', 'explore\n', 'a\x1b[31mb', 'a_b', 7, null];

  for (const type of hostile) {
    it(`is not restored: ${show(type)}`, () => {
      const h = harness();
      h.registry.restore([entry(h, { type }), entry(h, { agentId: 'valid1' })]);
      assert.deepEqual(
        h.registry.list().map((view) => view.agentId),
        ['valid1'],
      );
    });
  }
});

describe('a restored run record whose model or provider cannot be a command-line value', () => {
  const hostile: Array<[string, unknown]> = [
    ['starts with a dash', '--approve'],
    ['is a short flag', '-e'],
    ['holds a space', 'stub/model --approve'],
    ['holds a newline', 'stub/model\n'],
    ['holds a tab', 'stub\tmodel'],
    ['holds an escape sequence', 'stub/\x1b[31mmodel'],
    ['holds a C1 control character', 'stub/\x9bmodel'],
    ['holds a NUL', 'stub/\0model'],
    ['is empty', ''],
    ['is longer than 256 characters', 'm'.repeat(257)],
    ['is not a string', 7],
  ];

  for (const field of ['model', 'modelProvider'] as const) {
    for (const [label, value] of hostile) {
      it(`is restored without model and provider when its ${field} ${label}`, async () => {
        const h = harness();
        h.registry.restore([entry(h, { model: 'stub/model', modelProvider: 'stub', [field]: value })]);
        const view = h.registry.get('abc123');
        assert.ok(view, 'the run is still listed');
        assert.equal(view.model, undefined);
        assert.equal(view.sessionFile, join(h.sessionDir, 'child.jsonl'));

        await h.registry.sendMessage('abc123', 'more');
        assert.deepEqual(h.resolved, [{ agentId: 'abc123', type: 'general-purpose', model: undefined, modelProvider: undefined }]);
      });
    }
  }

  it('is restored without a provider that came without a model', async () => {
    const h = harness();
    h.registry.restore([entry(h, { model: undefined, modelProvider: 'stub' })]);
    await h.registry.sendMessage('abc123', 'more');
    assert.deepEqual(h.resolved, [{ agentId: 'abc123', type: 'general-purpose', model: undefined, modelProvider: undefined }]);
  });
});

describe("a restored run record whose session file is not one of this session's subagent sessions", () => {
  const hostile: Array<[string, (h: Harness) => unknown]> = [
    ['/etc/passwd', () => '/etc/passwd'],
    ['/dev/zero', () => '/dev/zero'],
    ['a path that leaves the session directory through ..', (h) => `${h.sessionDir}${sep}..${sep}..${sep}other.jsonl`],
    ['a path that leaves and names a .jsonl file elsewhere', (h) => `${h.sessionDir}${sep}nested${sep}..${sep}..${sep}main-session.jsonl`],
    ["a file in a sibling directory whose name starts with the session directory's", (h) => join(`${h.sessionDir}-other`, 'child.jsonl')],
    ['the main session file', (h) => join(h.root, 'sessions', 'main-session.jsonl')],
    ['the session directory itself', (h) => h.sessionDir],
    ['a relative path', () => 'child.jsonl'],
    ['a relative path into the session directory', (h) => relative(process.cwd(), join(h.sessionDir, 'child.jsonl'))],
    ['a file that is not .jsonl', (h) => join(h.sessionDir, 'abc123-0123456789ab.md')],
    ['a path with a NUL', (h) => join(h.sessionDir, 'child\0.jsonl')],
    ['an empty path', () => ''],
    ['a value that is not a string', () => 7],
  ];

  for (const [label, sessionFile] of hostile) {
    it(`is restored without it, and cannot be resumed: ${label}`, async () => {
      const h = harness();
      h.registry.restore([entry(h, { sessionFile: sessionFile(h) })]);
      const view = h.registry.get('abc123');
      assert.ok(view, 'the run is still listed');
      assert.equal(view.sessionFile, undefined);
      assert.equal(view.transcript.released, true);
      await assert.rejects(h.registry.sendMessage('abc123', 'more'), /abc123 has no session to resume/);
      assert.throws(() => h.registry.resume('abc123', 'more', { background: true }), /abc123 has no session to resume/);
      assert.deepEqual(h.launches, []);
    });
  }

  it('is restored without it when the main session has no session file', async () => {
    const h = harness({ withoutSessionDir: true });
    h.registry.restore([entry(h)]);
    assert.equal(h.registry.get('abc123')?.sessionFile, undefined);
    await assert.rejects(h.registry.sendMessage('abc123', 'more'), /abc123 has no session to resume/);
    assert.deepEqual(h.launches, []);
  });
});

describe('a restored run record with other malformed fields', () => {
  it("keeps today's handling: an unknown status drops it, bad numbers become defaults", () => {
    const h = harness();
    h.registry.restore([
      entry(h, { agentId: 'dropped', status: 'exploded' }),
      entry(h, { agentId: 'kept01', turns: 'many', startedAt: Number.NaN, usage: 'none' }),
    ]);
    assert.deepEqual(
      h.registry.list().map((view) => view.agentId),
      ['kept01'],
    );
    const view = h.registry.get('kept01');
    assert.equal(view?.turns, 0);
    assert.equal(view?.startedAt, undefined);
    assert.deepEqual(view?.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });
});
