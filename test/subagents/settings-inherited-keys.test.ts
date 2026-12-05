import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_SETTINGS, readSettings } from '../../extensions/subagents/settings.ts';

describe('readSettings: inherited property names', () => {
  for (const key of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__']) {
    it(`reports subagents.${key} as an unknown setting without throwing`, () => {
      const raw = JSON.parse(`{"subagents": {"${key}": 1}}`);
      const result = readSettings(raw);
      assert.deepEqual(result.settings, DEFAULT_SETTINGS);
      assert.equal(result.problems.length, 1);
      assert.match(result.problems[0], new RegExp(`Unknown setting subagents\\.${key}\\b`));
    });
  }

  it('keeps valid known settings next to an inherited-name key', () => {
    const result = readSettings(JSON.parse('{"subagents": {"constructor": true, "maxConcurrent": 2}}'));
    assert.equal(result.settings.maxConcurrent, 2);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /Unknown setting subagents\.constructor/);
  });
});
