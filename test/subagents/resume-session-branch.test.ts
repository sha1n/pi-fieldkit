import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type CraftedPaths, craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

type Entry = Record<string, unknown>;

const INVALID_TREE = 'the session file holds an invalid entry tree';
// An id carrying terminal controls and a marker, so a refusal that echoes file content is detectable.
const HOSTILE_ID = '\u001b[2J\u001b]0;pwned\u0007MARKER-ID';

const sessions = craftedSessions();
after(() => sessions.cleanup());

const entry = (id: unknown, parentId: unknown): Entry => {
  const value: Entry = {
    type: 'message',
    parentId,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: `message ${String(id)}`, timestamp: 1 },
  };
  if (id !== undefined) value.id = id;
  return value;
};

/** A session file of pi's header naming the parent's working directory, followed by `entries`. */
const withEntries =
  (entries: readonly Entry[]) =>
  (file: string, { cwd }: CraftedPaths): void => {
    const header = { type: 'session', version: 3, id: '0198c0de-0000-7000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', cwd };
    writeFileSync(file, `${[header, ...entries].map((value) => JSON.stringify(value)).join('\n')}\n`);
  };

function sessionResuming(make: (file: string, paths: CraftedPaths) => void) {
  return sessions.sessionWith((paths) => {
    mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
    const file = join(paths.sessionDir, 'child.jsonl');
    make(file, paths);
    return [runRecord('abc123', file)];
  });
}

const INVALID_GRAPHS: Record<string, Entry[]> = {
  'an entry that is its own parent': [entry('e0', null), entry('e1', 'e1')],
  'a two-entry loop': [entry('a', 'b'), entry('b', 'a')],
  'a three-entry loop below the leaf': [entry('a', 'c'), entry('b', 'a'), entry('c', 'b'), entry('leaf', 'c')],
  'a loop of numeric ids': [entry('e0', null), entry(7, 7)],
  'a leaf without an id above a loop': [entry('a', 'b'), entry('b', 'a'), entry(undefined, 'b')],
  'a dangling parent': [entry('e0', null), entry('e1', 'gone')],
  'a hostile id in a loop': [entry(HOSTILE_ID, HOSTILE_ID)],
};

describe('resuming a run whose session file is not a valid entry tree', () => {
  for (const [name, entries] of Object.entries(INVALID_GRAPHS)) {
    it(`fails without starting a child for ${name}`, async () => {
      const h = await sessionResuming(withEntries(entries));
      const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
      const text = textOf(resumed);
      assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
      assert.equal(resumed.isError, true, text);
      assert.ok(text.includes(`cannot resume the session: ${INVALID_TREE}`), text);
      assert.ok(!text.includes('MARKER-ID'), `the refusal names an id from the file: ${text}`);
      assert.ok(!text.includes('\u001b'), 'the refusal carries no terminal control');
      assert.ok(!text.includes(h.sessionDir), `the refusal names the session directory: ${text}`);
    });
  }

  it('starts the child with --session for a valid tree', async () => {
    const h = await sessionResuming(withEntries([entry('e0', null), entry('e1', 'e0'), entry('e2', 'e1')]));
    const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
    assert.notEqual(resumed.isError, true, textOf(resumed));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
  });
});
