import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_SETTINGS, readSettings } from '../../extensions/subagents/settings.ts';

describe('readSettings', () => {
  it('uses the design defaults when subagents is absent', () => {
    assert.deepEqual(DEFAULT_SETTINGS, { enabled: true, maxConcurrent: 4, shortcut: 'alt+a', defaultBackground: false });
    assert.deepEqual(readSettings({}), { settings: DEFAULT_SETTINGS, problems: [] });
    assert.deepEqual(readSettings(undefined), { settings: DEFAULT_SETTINGS, problems: [] });
  });

  it('returns a copy of the defaults, not the shared object', () => {
    const { settings } = readSettings({});
    assert.notEqual(settings, DEFAULT_SETTINGS);
  });

  it('overrides only the keys that are set', () => {
    const r = readSettings({ subagents: { maxConcurrent: 2, defaultBackground: true } });
    assert.deepEqual(r.settings, { ...DEFAULT_SETTINGS, maxConcurrent: 2, defaultBackground: true });
    assert.deepEqual(r.problems, []);
  });

  it('reads enabled false', () => {
    assert.equal(readSettings({ subagents: { enabled: false } }).settings.enabled, false);
  });

  it('accepts shortcut null, meaning no shortcut is registered', () => {
    const r = readSettings({ subagents: { shortcut: null } });
    assert.equal(r.settings.shortcut, null);
    assert.deepEqual(r.problems, []);
  });

  it('accepts a custom shortcut string', () => {
    assert.equal(readSettings({ subagents: { shortcut: 'ctrl+shift+a' } }).settings.shortcut, 'ctrl+shift+a');
  });

  it('reports a key of the wrong type, naming the key, and uses the default for it', () => {
    const cases: Array<Record<string, unknown>> = [
      { enabled: 'no' },
      { maxConcurrent: 0 },
      { maxConcurrent: -1 },
      { maxConcurrent: 1.5 },
      { maxConcurrent: '4' },
      { shortcut: '' },
      { shortcut: 3 },
      { defaultBackground: 'yes' },
    ];
    for (const bad of cases) {
      const key = Object.keys(bad)[0];
      const r = readSettings({ subagents: bad });
      assert.deepEqual(r.settings, DEFAULT_SETTINGS, key);
      assert.equal(r.problems.length, 1, key);
      assert.ok(r.problems[0].includes(`subagents.${key}`), r.problems[0]);
    }
  });

  it('keeps the valid keys when another key is invalid', () => {
    const r = readSettings({ subagents: { maxConcurrent: 'many', defaultBackground: true } });
    assert.deepEqual(r.settings, { ...DEFAULT_SETTINGS, defaultBackground: true });
    assert.equal(r.problems.length, 1);
  });

  it('reports an unknown key, to catch typos, and does not use it', () => {
    const r = readSettings({ subagents: { maxConcurent: 8 } });
    assert.deepEqual(r.settings, DEFAULT_SETTINGS);
    assert.equal(r.problems.length, 1);
    assert.ok(r.problems[0].includes('subagents.maxConcurent'), r.problems[0]);
  });

  it('reports every problem, one per invalid key', () => {
    const r = readSettings({ subagents: { enabled: 1, shortcut: 2, bogus: true } });
    assert.equal(r.problems.length, 3);
    for (const key of ['enabled', 'shortcut', 'bogus']) {
      assert.ok(
        r.problems.some((p) => p.includes(`subagents.${key}`)),
        key,
      );
    }
  });

  it('reports a subagents value that is not an object and uses the defaults', () => {
    for (const bad of ['on', 3, null, [], true]) {
      const r = readSettings({ subagents: bad });
      assert.deepEqual(r.settings, DEFAULT_SETTINGS, String(bad));
      assert.equal(r.problems.length, 1, String(bad));
      assert.ok(r.problems[0].includes('subagents'), r.problems[0]);
    }
  });

  it('never throws', () => {
    for (const input of [null, 'x', 42, { subagents: { enabled: {} } }]) {
      assert.doesNotThrow(() => readSettings(input));
    }
  });
});
