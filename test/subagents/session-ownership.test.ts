import assert from 'node:assert/strict';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry, type SubagentRunRecord } from '../../extensions/subagents/registry.ts';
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

/**
 * A registry of one parent whose child sessions live in `sessionDir`. The child of the run `agentId` reports the
 * session file `reports[agentId]` through `get_state`; new runs get the ids `ids` in order. `launches` holds what each
 * start or resume was launched with, by agent id; `records` every run record the registry persisted.
 */
function harness(ids: string[] = []) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'session-ownership-')));
  tempDirs.push(root);
  const sessionDir = join(root, 'sessions', '0198c0de-1a2b-7c3d-8e4f-0123456789ab', 'subagents');
  const owned = existingFile(join(sessionDir, 'child.jsonl'));
  const reports: Record<string, string> = {};
  const launches: Array<{ agentId: string; input: LaunchInput }> = [];
  const records: SubagentRunRecord[] = [];
  const spawn = asSpawn((cmd: string, args: readonly string[], spawnOptions: Record<string, unknown>) => {
    const proc = nodeSpawn(cmd, args, spawnOptions);
    spawned.push(proc);
    return proc;
  });
  const pending = [...ids];
  const registry = createRegistry({
    maxConcurrent: 1,
    createAgentId: () => {
      const id = pending.shift();
      assert.ok(id, 'the test named an id for every run it starts');
      return id;
    },
    resolveChild: ({ agentId }) => ({
      systemPrompt: 'You are a test subagent.\n',
      buildLaunch: (input: LaunchInput): ChildLaunch => {
        launches.push({ agentId, input });
        const stubOptions = reports[agentId] === undefined ? {} : { sessionFile: reports[agentId] };
        return {
          command: process.execPath,
          args: [STUB],
          cwd: import.meta.dirname,
          env: { ...process.env, STUB_SCENARIO: 'normal', STUB_OPTIONS: JSON.stringify(stubOptions) },
        };
      },
    }),
    runDefaults: {
      spawn,
      systemPromptDir: sessionDir,
      sessionDir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
    },
    appendEntry: (customType, data) => {
      if (customType === SUBAGENT_RUN_ENTRY) records.push(data);
    },
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return { registry, root, sessionDir, owned, reports, launches, records };
}

type Harness = ReturnType<typeof harness>;

/** A session entry holding a completed run record of `agentId` that names `sessionFile`. */
function record(agentId: string, sessionFile: unknown) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      agentId,
      type: 'general-purpose',
      description: `Restored ${agentId}`,
      background: false,
      status: 'completed',
      sessionFile,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turns: 1,
      startedAt: 1_000,
      endedAt: 2_000,
    },
  };
}

/** Starts a foreground run and waits for it to complete and close. */
async function runToCompletion(h: Harness, agentId: string): Promise<void> {
  const view = h.registry.start({ type: 'general-purpose', description: `run ${agentId}`, prompt: 'p' });
  assert.equal(view.agentId, agentId);
  const outcome = await h.registry.wait(agentId, { untilTerminal: true });
  assert.equal(outcome.kind, 'terminal');
  assert.equal(h.registry.get(agentId)?.state, 'completed');
}

/** Asserts that `agentId` holds no session file and that neither resume path launches a child for it. */
async function assertHoldsNoSession(h: Harness, agentId: string): Promise<void> {
  const view = h.registry.get(agentId);
  assert.ok(view, `${agentId} is still listed`);
  assert.equal(view.sessionFile, undefined, `${agentId} keeps no session file`);
  const before = h.launches.length;
  await assert.rejects(h.registry.sendMessage(agentId, 'more'), new RegExp(`^Error: agent ${agentId} has no session to resume$`));
  assert.throws(
    () => h.registry.resume(agentId, 'more', { background: true }),
    new RegExp(`^Error: agent ${agentId} has no session to resume$`),
  );
  assert.equal(h.launches.length, before, `no child was launched to resume ${agentId}`);
}

/** No launch resumed `file`, except those of `owner`. */
function assertOnlyOwnerResumed(h: Harness, file: string, owner: string): void {
  const intruders = h.launches.filter(({ agentId, input }) => agentId !== owner && input.resumeSessionFile === file);
  assert.deepEqual(intruders, [], `only ${owner} is resumed on its session file`);
}

describe('restored run records that name the same session file', () => {
  it('leave it to the first record; the second run keeps none and cannot be resumed', async () => {
    const h = harness();
    h.registry.restore([record('first1', h.owned), record('second', h.owned)]);
    assert.equal(h.registry.get('first1')?.sessionFile, h.owned);
    await assertHoldsNoSession(h, 'second');
  });

  it('leave it to the first record when the second spells it differently', async () => {
    const h = harness();
    const spellings = [
      `${h.sessionDir}${sep}nested${sep}..${sep}child.jsonl`,
      `${h.sessionDir}${sep}.${sep}child.jsonl`,
      `${h.sessionDir}${sep}${sep}child.jsonl`,
    ];
    h.registry.restore([record('first1', h.owned), ...spellings.map((spelling, i) => record(`alias${i}`, spelling))]);
    assert.equal(h.registry.get('first1')?.sessionFile, h.owned);
    for (const i of spellings.keys()) await assertHoldsNoSession(h, `alias${i}`);
  });

  it('still resume the owner on its file', async () => {
    const h = harness();
    h.registry.restore([record('first1', h.owned), record('second', h.owned)]);
    await h.registry.sendMessage('first1', 'more');
    assert.deepEqual(
      h.launches.map(({ agentId, input }) => [agentId, input.resumeSessionFile]),
      [['first1', h.owned]],
    );
  });

  it('keep the file with the run whose several records all name it', () => {
    const h = harness();
    h.registry.restore([record('first1', h.owned), record('first1', h.owned)]);
    assert.equal(h.registry.get('first1')?.sessionFile, h.owned);
  });

  it('do not resume a run on a file another run owns through a symbolic link in the session directory', async () => {
    const h = harness();
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    h.registry.restore([record('first1', h.owned), record('second', link)]);
    await assert.rejects(
      h.registry.sendMessage('second', 'more'),
      /^Error: agent second did not resume: cannot resume the session: the session file belongs to another subagent$/,
    );
    assertOnlyOwnerResumed(h, h.owned, 'first1');
  });
});

describe('a restored run record that names the session file of a live run', () => {
  it('is restored without it, and cannot be resumed', async () => {
    const h = harness(['live01']);
    h.reports.live01 = h.owned;
    await runToCompletion(h, 'live01');
    assert.equal(h.registry.get('live01')?.sessionFile, h.owned);

    h.registry.restore([record('forged', h.owned)]);
    await assertHoldsNoSession(h, 'forged');
    assertOnlyOwnerResumed(h, h.owned, 'live01');
  });
});

describe('a session file a running subagent reports', () => {
  it('is not kept when a restored run owns it; the run cannot be resumed and its record names none', async () => {
    const h = harness(['live01']);
    h.registry.restore([record('first1', h.owned)]);
    h.reports.live01 = h.owned;
    await runToCompletion(h, 'live01');
    await assertHoldsNoSession(h, 'live01');
    assert.equal(h.registry.get('first1')?.sessionFile, h.owned);
    const persisted = h.records.filter((data) => data.agentId === 'live01');
    assert.ok(persisted.length > 0, 'the run was recorded');
    for (const data of persisted) assert.equal(data.sessionFile, undefined, 'no record of the run names the file');
  });

  it('is not kept when an earlier live run owns it, even spelled differently', async () => {
    const h = harness(['live01', 'live02']);
    h.reports.live01 = h.owned;
    h.reports.live02 = `${h.sessionDir}${sep}nested${sep}..${sep}child.jsonl`;
    await runToCompletion(h, 'live01');
    await runToCompletion(h, 'live02');
    assert.equal(h.registry.get('live01')?.sessionFile, h.owned);
    await assertHoldsNoSession(h, 'live02');
  });

  it('is not kept when it is a symbolic link to the file another run owns; the run cannot be resumed', async () => {
    const h = harness(['live01', 'live02']);
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(h.owned, link);
    h.reports.live01 = h.owned;
    h.reports.live02 = link;
    await runToCompletion(h, 'live01');
    await runToCompletion(h, 'live02');
    // Strict session paths: a file reached through a link cannot be attributed to one run, so the report is not kept.
    await assertHoldsNoSession(h, 'live02');
    assert.equal(h.registry.get('live01')?.sessionFile, h.owned);
    assertOnlyOwnerResumed(h, h.owned, 'live01');
  });

  it('is not kept when it is a symbolic link to a file no run owns', async () => {
    const h = harness(['live01']);
    const link = join(h.sessionDir, 'alias.jsonl');
    symlinkSync(existingFile(join(h.sessionDir, 'unowned.jsonl')), link);
    h.reports.live01 = link;
    await runToCompletion(h, 'live01');
    await assertHoldsNoSession(h, 'live01');
  });

  it('is kept by its path alone when the child has not written it yet', async () => {
    const h = harness(['live01', 'live02']);
    const notYet = join(h.sessionDir, 'not-yet.jsonl');
    h.reports.live01 = notYet;
    h.reports.live02 = notYet;
    await runToCompletion(h, 'live01');
    await runToCompletion(h, 'live02');
    assert.equal(h.registry.get('live01')?.sessionFile, notYet);
    await assertHoldsNoSession(h, 'live02');
  });

  it('stays with its own run when that run reports it again on a resume', async () => {
    const h = harness(['live01']);
    h.reports.live01 = h.owned;
    await runToCompletion(h, 'live01');
    await h.registry.sendMessage('live01', 'more');
    const outcome = await h.registry.wait('live01', { untilTerminal: true });
    assert.equal(outcome.kind, 'terminal');
    assert.equal(h.registry.get('live01')?.sessionFile, h.owned);
    assert.deepEqual(
      h.launches.map(({ agentId, input }) => [agentId, input.resumeSessionFile]),
      [
        ['live01', undefined],
        ['live01', h.owned],
      ],
    );
  });

  it('of a distinct file is kept by each run', async () => {
    const h = harness(['live01', 'live02']);
    h.reports.live01 = h.owned;
    h.reports.live02 = existingFile(join(h.sessionDir, 'other.jsonl'));
    await runToCompletion(h, 'live01');
    await runToCompletion(h, 'live02');
    assert.equal(h.registry.get('live01')?.sessionFile, h.owned);
    assert.equal(h.registry.get('live02')?.sessionFile, h.reports.live02);
  });
});
