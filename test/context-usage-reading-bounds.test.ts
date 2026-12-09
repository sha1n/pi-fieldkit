import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_READING_PERCENT, nextReading, ReadingTracker } from '../extensions/context-usage/reading.ts';

type Entry = Record<string, unknown>;

const WINDOW = 1_000_000;
const usage = (percent: number | null, contextWindow = WINDOW) => ({
  tokens: percent === null ? null : Math.round((percent / 100) * contextWindow),
  contextWindow,
  percent,
});
const reading = (percent: number, contextWindow = WINDOW) => ({ percent, contextWindow });
const readingEntry = (details: unknown): Entry => ({
  type: 'custom_message',
  customType: 'context-usage',
  content: '',
  display: false,
  details,
});

/** Pi's session manager lookups over `byId`; fails the test instead of hanging when a walk does not stop. */
function source(leafId: string | null, byId: Map<unknown, Entry>, maxLookups = 50) {
  let lookups = 0;
  return {
    get lookups() {
      return lookups;
    },
    getLeafId: () => leafId,
    getEntry(id: string) {
      lookups++;
      if (lookups > maxLookups) throw new Error('the branch walk did not stop');
      return byId.get(id);
    },
  };
}

/** The tracker's reading for a single-branch session holding `entries`, oldest first. */
function lastReading(entries: Entry[]) {
  const byId = new Map<unknown, Entry>(
    entries.map((value, i) => [`e${i}`, { ...value, id: `e${i}`, parentId: i === 0 ? null : `e${i - 1}` }]),
  );
  return new ReadingTracker().last(source(entries.length === 0 ? null : `e${entries.length - 1}`, byId));
}

describe('ReadingTracker stops at an invalid or repeated parent id', () => {
  it('stops at an entry that is its own parent', () => {
    const byId = new Map<unknown, Entry>([['a', { ...readingEntry(reading(20)), id: 'a', parentId: 'a' }]]);
    const session = source('a', byId);
    assert.deepEqual(new ReadingTracker().last(session), reading(20));
    assert.ok(session.lookups <= 2, `looked up ${session.lookups} entries`);
  });

  it('stops at a loop of two or three entries, keeping the readings seen before the repeat', () => {
    const two = new Map<unknown, Entry>([
      ['a', { ...readingEntry(reading(10)), id: 'a', parentId: 'b' }],
      ['b', { ...readingEntry(reading(30)), id: 'b', parentId: 'a' }],
    ]);
    assert.deepEqual(new ReadingTracker().last(source('b', two)), reading(30));
    const three = new Map<unknown, Entry>([
      ['a', { ...readingEntry(reading(40)), id: 'a', parentId: 'c' }],
      ['b', { type: 'message', id: 'b', parentId: 'a' }],
      ['c', { type: 'message', id: 'c', parentId: 'b' }],
    ]);
    assert.deepEqual(new ReadingTracker().last(source('c', three)), reading(40));
  });

  it('stops at a parent id that is not a string, before looking it up', () => {
    const looped: Entry = { ...readingEntry(reading(90)), id: 7, parentId: 7 };
    const byId = new Map<unknown, Entry>([
      ['e1', { ...readingEntry(reading(20)), id: 'e1', parentId: 7 }],
      [7, looped],
    ]);
    const session = source('e1', byId);
    assert.deepEqual(new ReadingTracker().last(session), reading(20));
    assert.equal(session.lookups, 1, 'only the leaf was looked up');
  });

  it('stops at an empty parent id, before looking it up', () => {
    const byId = new Map<unknown, Entry>([
      ['e1', { ...readingEntry(reading(20)), id: 'e1', parentId: '' }],
      ['', { ...readingEntry(reading(90)), id: '', parentId: '' }],
    ]);
    const session = source('e1', byId);
    assert.deepEqual(new ReadingTracker().last(session), reading(20));
    assert.equal(session.lookups, 1, 'only the leaf was looked up');
  });
});

describe('context-usage readings follow one finite-number policy on write and read-back', () => {
  it('sets MAX_READING_PERCENT to 200, room for measurements past the window before compaction', () => {
    assert.equal(MAX_READING_PERCENT, 200);
  });

  it('reads back a reading at or below MAX_READING_PERCENT, an over-window one included', () => {
    assert.deepEqual(lastReading([readingEntry(reading(150))]), reading(150));
    assert.deepEqual(lastReading([readingEntry(reading(MAX_READING_PERCENT))]), reading(MAX_READING_PERCENT));
    assert.deepEqual(lastReading([readingEntry(reading(0))]), reading(0));
  });

  it('ignores on read-back a percentage that is negative, above MAX_READING_PERCENT or not finite', () => {
    for (const percent of [-1, MAX_READING_PERCENT + 0.001, 1e6, Number.MAX_VALUE]) {
      assert.equal(lastReading([readingEntry(reading(percent))]), undefined, `percent ${percent} alone`);
      assert.deepEqual(lastReading([readingEntry(reading(10)), readingEntry(reading(percent))]), reading(10), `percent ${percent}`);
    }
  });

  it('ignores on read-back a context window that is not finite or not positive', () => {
    for (const contextWindow of [Number.POSITIVE_INFINITY, 0, -1, Number.NaN]) {
      assert.equal(lastReading([readingEntry({ percent: 50, contextWindow })]), undefined, `window ${contextWindow} alone`);
      assert.deepEqual(
        lastReading([readingEntry(reading(10)), readingEntry({ percent: 50, contextWindow })]),
        reading(10),
        `window ${contextWindow}`,
      );
    }
  });

  it('does not let an implausible reading suppress later genuine readings', () => {
    assert.deepEqual(lastReading([readingEntry(reading(1e6)), readingEntry(reading(30))]), reading(30));
  });

  it('emits no reading for a percentage that is negative, above MAX_READING_PERCENT or not finite', () => {
    for (const percent of [-1, MAX_READING_PERCENT + 0.001, 1e6, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(nextReading(undefined, usage(percent), 10), null, `percent ${percent}`);
    }
    assert.deepEqual(nextReading(undefined, usage(MAX_READING_PERCENT), 10), reading(MAX_READING_PERCENT));
  });

  it('emits no reading for a context window that is not finite', () => {
    assert.equal(nextReading(undefined, usage(50, Number.POSITIVE_INFINITY), 10), null);
  });
});
