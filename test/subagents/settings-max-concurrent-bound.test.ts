import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as settingsModule from '../../extensions/subagents/settings.ts';
import { DEFAULT_SETTINGS, readSettings } from '../../extensions/subagents/settings.ts';

describe('readSettings: the maxConcurrent upper bound', () => {
  it('exports MAX_CONCURRENT as 16', () => {
    assert.equal((settingsModule as Record<string, unknown>).MAX_CONCURRENT, 16);
  });

  it('accepts 1 and 16', () => {
    for (const value of [1, 16]) {
      const r = readSettings({ subagents: { maxConcurrent: value } });
      assert.equal(r.settings.maxConcurrent, value);
      assert.deepEqual(r.problems, []);
    }
  });

  it('uses the default for a value above 16 and names the accepted range', () => {
    for (const value of [17, 1000]) {
      const r = readSettings({ subagents: { maxConcurrent: value } });
      assert.equal(r.settings.maxConcurrent, DEFAULT_SETTINGS.maxConcurrent, String(value));
      assert.equal(r.problems.length, 1, String(value));
      assert.ok(r.problems[0].includes('subagents.maxConcurrent'), r.problems[0]);
      assert.ok(r.problems[0].includes('16'), r.problems[0]);
    }
  });

  it('names the accepted range for a non-integer too', () => {
    const r = readSettings({ subagents: { maxConcurrent: 1.5 } });
    assert.equal(r.settings.maxConcurrent, DEFAULT_SETTINGS.maxConcurrent);
    assert.ok(r.problems[0].includes('16'), r.problems[0]);
  });
});
