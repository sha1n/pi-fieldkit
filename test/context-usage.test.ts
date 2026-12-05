import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextReading, ReadingTracker, readingEntry, readingMessage } from '../extensions/context-usage/reading.ts';
import { DEFAULT_STEP, readSettings } from '../extensions/context-usage/settings.ts';

const usage = (percent: number | null, contextWindow = 1_000_000) => ({
  tokens: percent === null ? null : Math.round((percent / 100) * contextWindow),
  contextWindow,
  percent,
});
const reading = (percent: number, contextWindow = 1_000_000) => ({ percent, contextWindow });
const message = (r: { percent: number; contextWindow: number }, customType = 'context-usage') => ({
  type: 'custom_message',
  customType,
  content: '',
  display: false,
  details: r,
});

describe('nextReading', () => {
  it('emits nothing when usage is unavailable', () => {
    assert.equal(nextReading(undefined, undefined, 10), null);
    assert.equal(nextReading(undefined, usage(null), 10), null);
    assert.equal(nextReading(reading(5), usage(null), 10), null);
  });

  it('emits nothing for a zero or negative window', () => {
    assert.equal(nextReading(undefined, usage(5, 0), 10), null);
    assert.equal(nextReading(undefined, { tokens: 10, contextWindow: -1, percent: 5 }, 10), null);
  });

  it('emits the first reading even below the first step', () => {
    assert.deepEqual(nextReading(undefined, usage(2.4), 10), reading(2.4));
  });

  it('emits nothing while the step bucket is unchanged', () => {
    assert.equal(nextReading(reading(2.4), usage(9.99), 10), null);
    assert.equal(nextReading(reading(10), usage(19.9), 10), null);
  });

  it('emits at an exact step boundary', () => {
    assert.deepEqual(nextReading(reading(9.9), usage(10), 10), reading(10));
    assert.deepEqual(nextReading(reading(19), usage(20), 10), reading(20));
  });

  it('emits one reading for a multi-step jump', () => {
    assert.deepEqual(nextReading(reading(3), usage(47), 10), reading(47));
  });

  it('emits nothing when usage drops below the baseline bucket', () => {
    assert.equal(nextReading(reading(42), usage(18), 10), null);
    assert.equal(nextReading(reading(42), usage(40), 10), null);
  });

  it('emits when the context window changes, even in the same step', () => {
    assert.deepEqual(nextReading(reading(12, 1_000_000), usage(12, 200_000), 10), reading(12, 200_000));
  });

  it('uses the configured step', () => {
    assert.equal(nextReading(reading(20), usage(24.9), 5), null);
    assert.deepEqual(nextReading(reading(20), usage(25), 5), reading(25));
    assert.equal(nextReading(reading(5), usage(7.49), 2.5), null);
    assert.deepEqual(nextReading(reading(5), usage(7.5), 2.5), reading(7.5));
  });

  it('emits nothing when off', () => {
    assert.equal(nextReading(undefined, usage(50), null), null);
    assert.equal(nextReading(reading(10), usage(90), null), null);
  });
});

/** The tracker's reading for a single-branch session holding `entries`, oldest first. */
const lastReading = (entries: Record<string, unknown>[]) => {
  const byId = new Map(entries.map((entry, i) => [`e${i}`, { ...entry, id: `e${i}`, parentId: i === 0 ? null : `e${i - 1}` }]));
  const leafId = entries.length === 0 ? null : `e${entries.length - 1}`;
  return new ReadingTracker().last({ getLeafId: () => leafId, getEntry: (id: string) => byId.get(id) });
};

describe('ReadingTracker', () => {
  it('returns undefined without readings', () => {
    assert.equal(lastReading([]), undefined);
    assert.equal(lastReading([{ type: 'message' }, message(reading(10), 'other')]), undefined);
  });

  it('returns the latest reading', () => {
    assert.deepEqual(lastReading([message(reading(10)), { type: 'message' }, message(reading(30))]), reading(30));
  });

  it('returns the highest reading, not the latest', () => {
    assert.deepEqual(lastReading([message(reading(45)), { type: 'message' }, message(reading(25))]), reading(45));
  });

  it('ignores readings before the latest window change', () => {
    assert.deepEqual(
      lastReading([message(reading(85, 1_000_000)), message(reading(12, 200_000)), message(reading(8, 200_000))]),
      reading(12, 200_000),
    );
  });

  it('ignores readings before the latest compaction', () => {
    assert.equal(lastReading([message(reading(80)), { type: 'compaction' }]), undefined);
    assert.deepEqual(lastReading([message(reading(80)), { type: 'compaction' }, message(reading(12))]), reading(12));
  });

  it('ignores reading entries with malformed details', () => {
    const bad = { type: 'custom_message', customType: 'context-usage', details: { percent: 'x' } };
    assert.deepEqual(lastReading([message(reading(10)), bad]), reading(10));
  });
});

describe('readingMessage', () => {
  it('states the rounded percent and the compact window size', () => {
    assert.equal(
      readingMessage(reading(19.6, 1_000_000)),
      '[context-usage] 20% of 1.0M tokens. Informational; act only if your instructions set a context budget.',
    );
    assert.match(readingMessage(reading(4.2, 200_000)), /^\[context-usage\] 4% of 200k tokens\. /);
  });
});

describe('readingEntry', () => {
  it('is a hidden custom message carrying the reading', () => {
    const r = reading(31, 200_000);
    assert.deepEqual(readingEntry(r), {
      type: 'custom_message',
      customType: 'context-usage',
      content: readingMessage(r),
      display: false,
      details: r,
    });
  });
});

describe('readSettings', () => {
  it('defaults to a 10-point step', () => {
    assert.equal(DEFAULT_STEP, 10);
    assert.deepEqual(readSettings(undefined), { settings: { step: 10 }, problems: [] });
    assert.deepEqual(readSettings({}), { settings: { step: 10 }, problems: [] });
  });

  it('accepts a positive number of points', () => {
    assert.deepEqual(readSettings({ contextUsage: { step: 5 } }), { settings: { step: 5 }, problems: [] });
    assert.deepEqual(readSettings({ contextUsage: { step: 2.5 } }), { settings: { step: 2.5 }, problems: [] });
  });

  it('accepts off', () => {
    assert.deepEqual(readSettings({ contextUsage: { step: 'off' } }), { settings: { step: null }, problems: [] });
  });

  it('falls back to the default for an invalid step, naming the key', () => {
    for (const step of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '10', 'on', null, true]) {
      const r = readSettings({ contextUsage: { step } });
      assert.equal(r.settings.step, 10, `step ${String(step)}`);
      assert.equal(r.problems.length, 1);
      assert.match(r.problems[0], /contextUsage\.step/);
    }
  });

  it('reports a non-object and unknown keys', () => {
    const r1 = readSettings({ contextUsage: 5 });
    assert.equal(r1.settings.step, 10);
    assert.match(r1.problems[0], /contextUsage must be an object/);
    const r2 = readSettings({ contextUsage: { stp: 5 } });
    assert.equal(r2.settings.step, 10);
    assert.match(r2.problems[0], /Unknown setting contextUsage\.stp/);
    const r3 = readSettings({ contextUsage: { stp: 1, step: 5 } });
    assert.equal(r3.settings.step, 5);
    assert.equal(r3.problems.length, 1);
  });
});
