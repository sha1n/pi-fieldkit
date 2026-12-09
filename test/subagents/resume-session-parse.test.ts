import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_SESSION_BRANCH_ENTRIES } from '../../lib/session-branch.ts';
import { type CraftedPaths, craftedSessions, flagValues, runRecord, textOf } from './fixtures/crafted-session.ts';

// Pi 1.8.0 loads a resumed session with `loadEntriesFromFile` (`dist/core/session-manager.js:328-372`): it splits the
// text at '\n', skips a line that is blank after `trim()`, calls `JSON.parse` on the line as it is (not trimmed) and
// skips a line that throws or parses to a falsy value (`parseSessionEntryLine`, :316-326, and `if (entry)`, :348, :358).
// `_loadEntries` (:744-757) then migrates by the header's `version ?? 1` (`migrateToCurrentVersion`, :75-86): below 2,
// `migrateV1ToV2` (:31-54) gives every entry a fresh id and links it to the one before. `_buildIndex` (:758-766) makes
// the last entry the leaf, and `getBranch` (:1103-1113) follows parent links without a visited set.

const INVALID_TREE = 'the session file holds an invalid entry tree';

const sessions = craftedSessions();
after(() => sessions.cleanup());

type Entry = Record<string, unknown>;

const entry = (id: string, parentId: string | null): Entry => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-01-01T00:00:01.000Z',
  message: { role: 'user', content: `message ${id}`, timestamp: 1 },
});

/** A session header; a `null` version leaves the field out. */
const header = (cwd: string, version: number | null) => {
  const value: Entry = { type: 'session', id: '0198c0de-0000-7000-8000-000000000001', timestamp: '2026-01-01T00:00:00.000Z', cwd };
  if (version !== null) value.version = version;
  return JSON.stringify(value);
};

/**
 * A session file of a header with `version` (none for `null`) naming the parent's working directory, followed by the
 * raw `lines`.
 */
const withLines =
  (lines: readonly string[], version: number | null = 3) =>
  (file: string, { cwd }: CraftedPaths): void => {
    writeFileSync(file, `${[header(cwd, version), ...lines].join('\n')}\n`);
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
  assert.deepEqual(h.spawns, [], 'no child is spawned for the resume');
  assert.equal(resumed.isError, true, textOf(resumed));
  assert.ok(textOf(resumed).includes(`cannot resume the session: ${INVALID_TREE}`), textOf(resumed));
}

async function assertResumes(make: (file: string, paths: CraftedPaths) => void): Promise<void> {
  const h = await sessionResuming(make);
  const resumed = await h.call('SendMessage', { to: 'abc123', message: 'more' });
  assert.notEqual(resumed.isError, true, textOf(resumed));
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(flagValues(h.spawns[0]!, '--session'), [join(h.sessionDir, 'child.jsonl')]);
}

const json = (value: unknown) => JSON.stringify(value);

/** Characters `String.prototype.trim` removes but `JSON.parse` does not accept as whitespace, so pi skips the line. */
const PI_SKIPPED_PADDING: Record<string, string> = {
  'a byte order mark': '\uFEFF',
  'a no-break space': '\u00A0',
  'a vertical tab': '\u000B',
  'a line separator': '\u2028',
  'an ideographic space': '\u3000',
};

describe('the resume preflight parses a session file as pi does', () => {
  for (const [name, padding] of Object.entries(PI_SKIPPED_PADDING)) {
    it(`refuses a file whose last line pi skips for ${name}, leaving a cyclic leaf`, async () => {
      // pi's leaf is `a`, its own parent; a trimming parser would take `b`, a valid root, as the leaf.
      await assertRefused(withLines([json(entry('a', 'a')), `${padding}${json(entry('b', null))}`]));
    });

    it(`refuses a file whose last line pi skips for ${name} after the entry, leaving a cyclic leaf`, async () => {
      await assertRefused(withLines([json(entry('a', 'a')), `${json(entry('b', null))}${padding}`]));
    });

    it(`resumes a file whose only invalid entry is on a line pi skips for ${name}`, async () => {
      await assertResumes(withLines([json(entry('e0', null)), json(entry('e1', 'e0')), `${padding}${json(entry('z', 'z'))}`]));
    });
  }

  it('refuses a file where a line pi skips would redefine an id on the branch to break a loop', async () => {
    // pi keeps `x` as the child of `e1`, so its branch loops e1 → x → e1; the skipped line would make `x` a root.
    const lines = [json(entry('e1', 'x')), json(entry('x', 'e1')), `\uFEFF${json(entry('x', null))}`, json(entry('leaf', 'e1'))];
    await assertRefused(withLines(lines));
  });

  for (const falsy of ['null', 'false', '0', '""']) {
    it(`resumes a file whose last line parses to ${falsy}, which pi leaves out`, async () => {
      await assertResumes(withLines([json(entry('e0', null)), json(entry('e1', 'e0')), falsy]));
    });
  }

  it('resumes a file whose valid lines carry the JSON whitespace pi accepts', async () => {
    await assertResumes(withLines([` \t${json(entry('e0', null))}\r`, `${json(entry('e1', 'e0'))} `]));
  });
});

describe('the resume preflight validates the branch pi walks after migrating an older session', () => {
  // Ids and links a version 3 file would walk as a loop; pi replaces them in an older file.
  const looping = [json(entry('a', 'b')), json(entry('b', 'a')), json(entry('c', 'c'))];

  it('resumes a version 1 file whose ids and links would loop, since pi relinks its entries', async () => {
    await assertResumes(withLines(looping, 1));
  });

  it('resumes a file without a version whose ids and links would loop, since pi treats it as version 1', async () => {
    await assertResumes(withLines(looping, null));
  });

  it('refuses a version 2 file whose links loop, since pi keeps its links', async () => {
    await assertRefused(withLines(looping, 2));
  });

  it('refuses a version 3 file whose links loop', async () => {
    await assertRefused(withLines(looping, 3));
  });

  it('refuses a version 1 file of more than MAX_SESSION_BRANCH_ENTRIES entries', async () => {
    await assertRefused(
      withLines(
        Array.from({ length: MAX_SESSION_BRANCH_ENTRIES + 1 }, () => '{}'),
        1,
      ),
    );
  });

  it('resumes a version 1 file of exactly MAX_SESSION_BRANCH_ENTRIES entries', async () => {
    await assertResumes(
      withLines(
        Array.from({ length: MAX_SESSION_BRANCH_ENTRIES }, () => '{}'),
        1,
      ),
    );
  });
});
