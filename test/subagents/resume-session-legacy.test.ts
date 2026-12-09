import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type CraftedPaths, craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

// Pi 1.8.0 (`dist/core/session-manager.js`) migrates a loaded session by `header?.version ?? 1` compared with `<`
// (`migrateToCurrentVersion`, :75-86, version read at :77), so a version that is an object without a usable
// `toString`/`valueOf` throws a TypeError there. Below 2, `migrateV1ToV2` (:31-54) assigns `entry.id` and
// `entry.parentId` (:39-40) on every non-session entry; on a number, boolean or string that throws a TypeError in the
// module's strict mode. An array or any other object takes the assignment.

const INVALID_TREE = 'the session file holds an invalid entry tree';

const sessions = craftedSessions();
after(() => sessions.cleanup());

const legacyEntry = (text: string) =>
  JSON.stringify({ type: 'message', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: text, timestamp: 1 } });

/** A session file whose header, naming the parent's working directory, has the raw JSON `version` (none when undefined). */
const withHeader =
  (version: string | undefined, lines: readonly string[]) =>
  (file: string, { cwd }: CraftedPaths): void => {
    const fields = `"type":"session","id":"0198c0de-0000-7000-8000-000000000001","timestamp":"2026-01-01T00:00:00.000Z","cwd":${JSON.stringify(cwd)}`;
    const header = version === undefined ? `{${fields}}` : `{${fields},"version":${version}}`;
    writeFileSync(file, `${[header, ...lines].join('\n')}\n`);
  };

function sessionResuming(make: (file: string, paths: CraftedPaths) => void) {
  return sessions.sessionWith((paths) => {
    mkdirSync(paths.sessionDir, { recursive: true, mode: 0o700 });
    const file = join(paths.sessionDir, 'child.jsonl');
    make(file, paths);
    return [runRecord('abc123', file)];
  });
}

async function assertRefused(make: (file: string, paths: CraftedPaths) => void): Promise<void> {
  const h = await sessionResuming(make);
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  const text = textOf(resumed);
  assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
  assert.equal(resumed.isError, true, text);
  assert.ok(text.includes(`cannot resume the session: ${INVALID_TREE}`), text);
  assert.doesNotMatch(text, /TypeError|Cannot convert|Cannot create property|primitive/, 'the refusal carries no runtime error');
}

async function assertResumes(make: (file: string, paths: CraftedPaths) => void): Promise<void> {
  const h = await sessionResuming(make);
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.notEqual(resumed.isError, true, textOf(resumed));
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
}

const ENTRY = (id: string, parentId: string | null) =>
  JSON.stringify({
    type: 'message',
    id,
    parentId,
    timestamp: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', content: id, timestamp: 1 },
  });
const VALID_TREE = [ENTRY('e0', null), ENTRY('e1', 'e0')];

describe('resuming a session file whose header version is not a number', () => {
  const versions: Record<string, string> = {
    'an object without a usable toString': '{"toString":null}',
    'an object without a usable toString or valueOf': '{"toString":null,"valueOf":null}',
    'an empty object': '{}',
    'a numeric string': '"1"',
    'a non-numeric string': '"abc"',
    'an array': '[1]',
    'an empty array': '[]',
    null: 'null',
    'a boolean': 'true',
  };
  for (const [name, version] of Object.entries(versions)) {
    it(`fails without starting a child for ${name}`, async () => {
      await assertRefused(withHeader(version, VALID_TREE));
    });
  }

  it('resumes a version 3 file with a valid tree', async () => {
    await assertResumes(withHeader('3', VALID_TREE));
  });
});

describe('resuming an older session file whose entries pi cannot relink', () => {
  const malformed: Record<string, string> = {
    'a number': '1',
    'a boolean': 'true',
    'a string': '"text"',
    'an array': '[1]',
    'an empty array': '[]',
  };
  for (const [versionName, version] of [
    ['version 1', '1'],
    ['version 0', '0'],
    ['no version', undefined],
  ] as const) {
    for (const [name, line] of Object.entries(malformed)) {
      it(`fails without starting a child for a file with ${versionName} holding ${name} as an entry`, async () => {
        await assertRefused(withHeader(version, [legacyEntry('first'), line, legacyEntry('last')]));
      });
    }

    it(`resumes an ordinary file with ${versionName}`, async () => {
      await assertResumes(withHeader(version, [legacyEntry('first'), legacyEntry('second')]));
    });
  }

  it('resumes a version 1 file holding entries of any object shape, which pi relinks', async () => {
    const compaction = JSON.stringify({ type: 'compaction', firstKeptEntryIndex: 1, summary: 's' });
    await assertResumes(withHeader('1', [legacyEntry('first'), '{}', '{"type":"custom"}', compaction, legacyEntry('last')]));
  });
});
