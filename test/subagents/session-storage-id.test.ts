import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

const sessions = craftedSessions();
after(() => sessions.cleanup());

const childSession = (cwd: string) =>
  `${[
    { type: 'session', id: 'child', version: 3, cwd, timestamp: '2026-01-01T00:00:00Z' },
    { type: 'message', id: 'e0', parentId: null, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'q' } },
  ]
    .map((entry) => JSON.stringify(entry))
    .join('\n')}\n`;

/** `<sessionsDir>/<storageId>/subagents/child.jsonl`, created as a regular child session file of a child that ran in `cwd`. */
function childSessionFile(sessionsDir: string, storageId: string, cwd: string): string {
  const dir = join(sessionsDir, storageId, 'subagents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'child.jsonl');
  writeFileSync(file, childSession(cwd));
  return file;
}

async function freshLaunch(h: Awaited<ReturnType<typeof sessions.sessionWith>>) {
  const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
  assert.notEqual(started.isError, true, textOf(started));
  assert.equal(h.spawns.length, 1);
  return h.spawns[0]!;
}

const A = '0198c0de-1a2b-7c3d-8e4f-0123456789ab';
const B = '0198c0de-1a2b-7c3d-8e4f-ba9876543210';
const PI_NAME = `2026-01-01T00-00-00-000Z_${A}.jsonl`;

/** The run is started without a session directory, and a restored record below `<dir>/<blocked>/subagents` is unusable. */
async function assertNoSessionDirectory(sessionFileName: string, sessionId: string, blocked: string) {
  const h = await sessions.sessionWith(({ sessionsDir, cwd }) => [runRecord('abc123', childSessionFile(sessionsDir, blocked, cwd))], {
    sessionId,
    sessionFileName,
  });
  const args = await freshLaunch(h);
  assert.deepEqual(flagValues(args, '--session-dir'), []);
  assert.ok(args.includes('--no-session'), 'the child is started with --no-session');
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.equal(resumed.isError, true, textOf(resumed));
  assert.equal(h.spawns.length, 1, 'the restored session file is unusable');
}

describe("a main session file in pi's name format, <timestamp>_<uuid>.jsonl", () => {
  for (const [label, sessionId] of [
    ['equal to the id in the name', A],
    ['naming a sibling session', B],
    ['that is not a valid name', '../x'],
  ] as const) {
    it(`uses <dir>/<id in the name>/subagents with a header id ${label}`, async () => {
      const h = await sessions.sessionWith(() => [], { sessionId, sessionFileName: PI_NAME });
      assert.deepEqual(flagValues(await freshLaunch(h), '--session-dir'), [join(h.sessionsDir, A, 'subagents')]);
    });
  }

  it('resumes a child session recorded below <dir>/<id in the name>/subagents whatever the header id', async () => {
    const h = await sessions.sessionWith(({ sessionsDir, cwd }) => [runRecord('abc123', childSessionFile(sessionsDir, A, cwd))], {
      sessionId: B,
      sessionFileName: PI_NAME,
    });
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
  });
});

describe('a pi-named main session file whose header id names a sibling session', () => {
  const options = { sessionId: B, sessionFileName: PI_NAME };

  it("does not resume the sibling's child session", async () => {
    const h = await sessions.sessionWith(({ sessionsDir, cwd }) => [runRecord('abc123', childSessionFile(sessionsDir, B, cwd))], options);
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.equal(resumed.isError, true, textOf(resumed));
    assert.deepEqual(h.spawns, [], 'no child is spawned on the sibling session');
  });

  it("does not start new children in the sibling's session directory", async () => {
    const h = await sessions.sessionWith(() => [], options);
    const sessionDirs = flagValues(await freshLaunch(h), '--session-dir');
    assert.deepEqual(sessionDirs, [join(h.sessionsDir, A, 'subagents')]);
    assert.ok(!existsSync(join(h.sessionsDir, B)), 'nothing is created under the sibling id');
  });
});

describe('a custom main session file name with several underscore-delimited segments', () => {
  for (const sessionId of ['c', 'b_c', 'a_b_c', B]) {
    it(`a_b_c.jsonl uses <dir>/a_b_c/subagents with header id ${sessionId}`, async () => {
      const h = await sessions.sessionWith(() => [], { sessionId, sessionFileName: 'a_b_c.jsonl' });
      assert.deepEqual(flagValues(await freshLaunch(h), '--session-dir'), [join(h.sessionsDir, 'a_b_c', 'subagents')]);
    });
  }

  it('a_b_c.jsonl resumes a child below a_b_c/subagents and not below a suffix its header id names', async () => {
    const h = await sessions.sessionWith(
      ({ sessionsDir, cwd }) => [
        runRecord('own001', childSessionFile(sessionsDir, 'a_b_c', cwd)),
        runRecord('suf002', childSessionFile(sessionsDir, 'b_c', cwd)),
      ],
      { sessionId: 'b_c', sessionFileName: 'a_b_c.jsonl' },
    );
    const own = await h.call('SendMessage', { to: 'own001', message: 'more' });
    assert.notEqual(own.isError, true, textOf(own));
    assert.equal(h.spawns.length, 1);
    const suffix = await h.call('SendMessage', { to: 'suf002', message: 'more' });
    assert.equal(suffix.isError, true, textOf(suffix));
    assert.equal(h.spawns.length, 1, 'no child is spawned on the suffix session');
  });
});

describe('a custom main session file named like a pi session id', () => {
  for (const [label, sessionId] of [
    ['equal to the name', A],
    ['naming another session', B],
  ] as const) {
    it(`<uuid>.jsonl gets no session directory with a header id ${label}`, async () => {
      await assertNoSessionDirectory(`${A}.jsonl`, sessionId, A);
    });
  }
});

describe("a main session file name almost in pi's format", () => {
  for (const sessionFileName of [
    `2026-01-01_${A}.jsonl`,
    `2026-01-01T00-00-00Z_${A}.jsonl`,
    `2026-01-01T00-00-00-000_${A}.jsonl`,
    `x2026-01-01T00-00-00-000Z_${A}.jsonl`,
    `2026-01-01T00-00-00-000Z_${A}_x.jsonl`,
    '2026-01-01T00-00-00-000Z_my-id.jsonl',
  ]) {
    const stem = sessionFileName.slice(0, -'.jsonl'.length);
    it(`${sessionFileName} is a custom name: it uses <dir>/<stem>/subagents and not its header id`, async () => {
      const sessionId = sessionFileName.includes(A) ? A : 'my-id';
      const h = await sessions.sessionWith(() => [], { sessionId, sessionFileName });
      assert.deepEqual(flagValues(await freshLaunch(h), '--session-dir'), [join(h.sessionsDir, stem, 'subagents')]);
      assert.ok(!existsSync(join(h.sessionsDir, sessionId)), 'nothing is created under the header id');
    });
  }
});

describe('a main session file with a custom name', () => {
  it('my-session.jsonl uses <dir>/my-session/subagents whatever its header id', async () => {
    const h = await sessions.sessionWith(() => [], { sessionId: 'BBB', sessionFileName: 'my-session.jsonl' });
    assert.deepEqual(flagValues(await freshLaunch(h), '--session-dir'), [join(h.sessionsDir, 'my-session', 'subagents')]);
  });

  it('my-session.jsonl resumes a child below my-session/subagents and not below its header id', async () => {
    const h = await sessions.sessionWith(
      ({ sessionsDir, cwd }) => [
        runRecord('own001', childSessionFile(sessionsDir, 'my-session', cwd)),
        runRecord('sib002', childSessionFile(sessionsDir, 'BBB', cwd)),
      ],
      { sessionId: 'BBB', sessionFileName: 'my-session.jsonl' },
    );
    const own = await h.call('SendMessage', { to: 'own001', message: 'more' });
    assert.notEqual(own.isError, true, textOf(own));
    assert.equal(h.spawns.length, 1);
    const sibling = await h.call('SendMessage', { to: 'sib002', message: 'more' });
    assert.equal(sibling.isError, true, textOf(sibling));
    assert.equal(h.spawns.length, 1, 'no child is spawned on the sibling session');
  });

  for (const sessionFileName of ['my session.jsonl', 'my.session.jsonl', `${'x'.repeat(129)}.jsonl`]) {
    it(`${JSON.stringify(sessionFileName.length > 40 ? `${sessionFileName.slice(0, 8)}…` : sessionFileName)} gets no session directory`, async () => {
      await assertNoSessionDirectory(sessionFileName, 'BBB', 'BBB');
    });
  }
});
