import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_TRANSCRIPT_FILE_BYTES } from '../extensions/subagents/session-file.ts';
import { MAX_SESSION_BRANCH_ENTRIES, sessionBranch } from '../lib/session-branch.ts';

type Entry = Record<string, unknown>;

const entry = (id: unknown, parentId: unknown, extra: Entry = {}): Entry => ({ type: 'message', id, parentId, ...extra });

/** A linear chain e0..e(n-1), each linked to the one before it. */
const chain = (length: number): Entry[] => Array.from({ length }, (_, i) => entry(`e${i}`, i === 0 ? null : `e${i - 1}`));

const ids = (result: ReturnType<typeof sessionBranch>) => (result.ok ? result.branch.map((e: Record<string, unknown>) => e.id) : result);

describe('sessionBranch walks a valid session tree', () => {
  it('returns the branch from the root to the last entry when no leaf is given', () => {
    assert.deepEqual(ids(sessionBranch(chain(3))), ['e0', 'e1', 'e2']);
  });

  it('returns the branch ending at the given leaf, leaving out entries of other branches', () => {
    const entries = [entry('r', null), entry('a', 'r'), entry('b', 'r'), entry('c', 'a')];
    assert.deepEqual(ids(sessionBranch(entries, 'c')), ['r', 'a', 'c']);
    assert.deepEqual(ids(sessionBranch(entries, 'b')), ['r', 'b']);
    assert.deepEqual(ids(sessionBranch(entries)), ['r', 'a', 'c']);
  });

  it('returns the entries themselves, unchanged', () => {
    const entries = chain(2);
    const result = sessionBranch(entries);
    assert.ok(result.ok);
    assert.equal(result.branch[0], entries[0]);
    assert.equal(result.branch[1], entries[1]);
  });

  it('returns an empty branch for no entries and for a null leaf', () => {
    assert.deepEqual(ids(sessionBranch([])), []);
    assert.deepEqual(ids(sessionBranch(chain(2), null)), []);
  });

  it('ignores invalid entries that are not on the walked branch', () => {
    const entries = [entry(5, 5), entry('x', 'x'), 'not an entry', entry('e0', null), entry('e1', 'e0')];
    assert.deepEqual(ids(sessionBranch(entries, 'e1')), ['e0', 'e1']);
  });
});

describe('sessionBranch rejects a branch that cannot be walked safely', () => {
  it('reports a cycle for an entry that is its own parent', () => {
    assert.deepEqual(sessionBranch([entry('a', 'a')]), { ok: false, reason: 'cycle' });
  });

  it('reports a cycle for a two-entry loop', () => {
    assert.deepEqual(sessionBranch([entry('a', 'b'), entry('b', 'a')]), { ok: false, reason: 'cycle' });
  });

  it('reports a cycle for a three-entry loop reached from a leaf outside it', () => {
    const entries = [entry('a', 'c'), entry('b', 'a'), entry('c', 'b'), entry('leaf', 'c')];
    assert.deepEqual(sessionBranch(entries), { ok: false, reason: 'cycle' });
  });

  it('reports an invalid entry for an id that is missing, empty or not a string', () => {
    for (const id of [undefined, '', 5, true, null, {}, ['a']]) {
      const leaf: Entry = { type: 'message', parentId: 'e0' };
      if (id !== undefined) leaf.id = id;
      assert.deepEqual(sessionBranch([entry('e0', null), leaf]), { ok: false, reason: 'invalid-entry' }, `id ${JSON.stringify(id)}`);
    }
  });

  it('reports an invalid entry for an id that is not a string on a loop pi would follow', () => {
    assert.deepEqual(sessionBranch([entry(1, 1)]), { ok: false, reason: 'invalid-entry' });
    assert.deepEqual(sessionBranch([entry(true, true)]), { ok: false, reason: 'invalid-entry' });
  });

  it('reports an invalid entry for a parentId that is missing or neither a string nor null', () => {
    const missing: Entry = { type: 'message', id: 'e1' };
    assert.deepEqual(sessionBranch([entry('e0', null), missing]), { ok: false, reason: 'invalid-entry' });
    for (const parentId of [0, 1, true, false, {}, ['e0']]) {
      assert.deepEqual(
        sessionBranch([entry('e0', null), entry('e1', parentId)]),
        { ok: false, reason: 'invalid-entry' },
        `parentId ${JSON.stringify(parentId)}`,
      );
    }
  });

  it('reports an invalid entry for a branch entry that is not an object', () => {
    for (const value of [null, 'e0', 5, ['e0']]) {
      assert.deepEqual(sessionBranch([value]), { ok: false, reason: 'invalid-entry' }, `entry ${JSON.stringify(value)}`);
    }
  });

  it('reports a dangling parent for a parentId no entry has, the empty string included', () => {
    assert.deepEqual(sessionBranch([entry('e0', null), entry('e1', 'gone')]), { ok: false, reason: 'dangling-parent' });
    assert.deepEqual(sessionBranch([entry('e0', null), entry('e1', '')]).ok, false);
  });

  it('reports a missing leaf for a leaf id no entry has', () => {
    assert.deepEqual(sessionBranch(chain(2), 'gone'), { ok: false, reason: 'missing-leaf' });
  });
});

describe('sessionBranch bounds the length of a walk', () => {
  it('sets MAX_SESSION_BRANCH_ENTRIES to the most entries a session file of MAX_TRANSCRIPT_FILE_BYTES can hold', () => {
    // A pi entry line is at least 64 bytes, so a file of at most MAX_TRANSCRIPT_FILE_BYTES holds no more entries.
    assert.equal(MAX_SESSION_BRANCH_ENTRIES, MAX_TRANSCRIPT_FILE_BYTES / 64);
  });

  it('accepts a branch of exactly MAX_SESSION_BRANCH_ENTRIES entries and rejects one more', () => {
    const entries = chain(MAX_SESSION_BRANCH_ENTRIES + 1);
    assert.equal(sessionBranch(entries.slice(0, MAX_SESSION_BRANCH_ENTRIES)).ok, true);
    assert.deepEqual(sessionBranch(entries), { ok: false, reason: 'too-long' });
  });

  it('walks a long cycle in time linear in its length', () => {
    const length = 200_000;
    const entries = Array.from({ length }, (_, i) => entry(`e${i}`, `e${(i + length - 1) % length}`));
    const started = performance.now();
    assert.deepEqual(sessionBranch(entries), { ok: false, reason: 'cycle' });
    assert.ok(performance.now() - started < 5000, 'the walk finished in under 5 s');
  });
});
