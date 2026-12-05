import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

const sessions = craftedSessions();
after(() => sessions.cleanup());

/** A child session file in `sessionDir`, created as a regular file. */
function childSessionFile(sessionDir: string): string {
  const file = join(sessionDir, 'child.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
}

const show = (id: string) => JSON.stringify(id.length > 20 ? `${id.slice(0, 8)}…(${id.length} chars)` : id);

describe('a main session file named by pi', () => {
  for (const sessionId of ['0198c0de-1a2b-7c3d-8e4f-0123456789ab', '3f2504e0-4f89-41d3-9a0c-0305e82c3301']) {
    it(`places the subagent sessions of ${show(sessionId)} below the directory of the id in its name`, async () => {
      const h = await sessions.sessionWith(() => [], { sessionId });
      const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
      assert.notEqual(started.isError, true, textOf(started));
      assert.equal(h.spawns.length, 1);
      assert.deepEqual(flagValues(h.spawns[0]!, '--session-dir'), [join(h.sessionsDir, sessionId, 'subagents')]);
    });
  }
});

describe('a custom main session file name at the length limit', () => {
  it('places the subagent sessions of a 128-character name below the directory of that name', async () => {
    const stem = 'x'.repeat(128);
    const h = await sessions.sessionWith(() => [], { sessionFileName: `${stem}.jsonl` });
    const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
    assert.notEqual(started.isError, true, textOf(started));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session-dir'), [join(h.sessionsDir, stem, 'subagents')]);
  });
});

describe('a main session id that is not a valid name, as a crafted session header holds', () => {
  const invalid = ['../x', 'a/b', '', 'x'.repeat(129), 'a\0b', '..', 'a\\b', 'a b'];

  for (const sessionId of invalid) {
    it(`${show(sessionId)}: a new child is started as for a main session without a session file`, async () => {
      const h = await sessions.sessionWith(() => [], { sessionId, sessionFileName: 'main session.jsonl' });
      const started = await h.call('Agent', { description: 'Do it', prompt: 'p' });
      assert.notEqual(started.isError, true, textOf(started));
      assert.equal(h.spawns.length, 1);
      assert.deepEqual(flagValues(h.spawns[0]!, '--session-dir'), [], 'no --session-dir is built from the id');
      assert.ok(h.spawns[0]!.includes('--no-session'), 'the child is started with --no-session');
      for (const prompt of flagValues(h.spawns[0]!, '--append-system-prompt')) {
        assert.ok(!prompt!.startsWith(h.sessionsDir), `the prompt file ${prompt} is not placed by the session id`);
      }
    });
  }

  for (const sessionId of invalid.filter((id) => !id.includes('\0'))) {
    it(`${show(sessionId)}: a restored record in the directory the id names keeps no session file`, async () => {
      const h = await sessions.sessionWith(({ sessionDir }) => [runRecord('abc123', childSessionFile(sessionDir))], {
        sessionId,
        sessionFileName: 'main session.jsonl',
      });
      const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
      assert.equal(resumed.isError, true, textOf(resumed));
      assert.match(textOf(resumed), /no session to resume/);
      assert.deepEqual(h.spawns, []);
    });
  }
});
