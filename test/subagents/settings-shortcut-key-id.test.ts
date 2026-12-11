import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Key, matchesKey } from '@earendil-works/pi-tui';
import { DEFAULT_SETTINGS, readSettings } from '../../extensions/subagents/settings.ts';

// The panel shortcut comes from pi's merged settings, project settings included, and is drawn in Agent results.
// Pi parses a key id as optional `ctrl`, `shift`, `alt` or `super` modifiers, each at most once and joined by `+`,
// followed by one base key, case-insensitively (pi-tui dist/keys.js parseKeyId; base keys in dist/keys.d.ts KeyId).
const PROBLEM = 'Setting subagents.shortcut must be a pi key id such as ctrl+alt+a or ctrl+shift+a, or null; using the default.';
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

const LETTERS = [...'abcdefghijklmnopqrstuvwxyz'];
const DIGITS = [...'0123456789'];
const piKey = Key as unknown as Record<string, unknown>;
/** Every base key the installed pi names in its `Key` helper: special keys and symbols. */
const PI_BASE_KEYS = Object.values(piKey).filter((value): value is string => typeof value === 'string');
/** Every modifier combination helper of pi's `Key`, such as `Key.ctrlShift`. */
const PI_MODIFIERS = Object.values(piKey).filter((value): value is (key: string) => string => typeof value === 'function');

// Without a navigation key, so that a panel shortcut equal to its default is not reported as a duplicate.
const shortcutOf = (value: unknown) => readSettings({ subagents: { shortcut: value, navigateShortcut: null } });

/** `text` quoted, with every character outside printable ASCII escaped, for an assertion message. */
const printable = (text: string) =>
  JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function assertAccepted(value: string): void {
  const r = shortcutOf(value);
  assert.deepEqual(r.problems, [], `${JSON.stringify(value)} is accepted`);
  assert.equal(r.settings.shortcut, value);
}

function assertRejected(value: unknown): void {
  const label = typeof value === 'string' ? printable(value) : String(value);
  const r = shortcutOf(value);
  assert.deepEqual(r.problems, [PROBLEM], `${label} is reported`);
  assert.equal(r.settings.shortcut, DEFAULT_SETTINGS.shortcut, `${label} falls back to the default`);
}

describe('subagents.shortcut is checked against pi key ids', () => {
  it('finds the special and symbol keys in the installed pi', () => {
    for (const key of ['escape', 'enter', 'tab', 'space', 'pageUp', 'f12', '`', '+', '?']) assert.ok(PI_BASE_KEYS.includes(key), key);
    assert.ok(PI_MODIFIERS.length >= 4, `${PI_MODIFIERS.length} modifier helpers`);
  });

  it('accepts every base key of pi, bare and with every modifier combination pi names', () => {
    for (const base of [...LETTERS, ...DIGITS, ...PI_BASE_KEYS]) {
      assertAccepted(base);
      for (const modify of PI_MODIFIERS) assertAccepted(modify(base));
    }
  });

  it('accepts all four modifiers and any letter case, as pi lowercases a key id', () => {
    for (const value of ['ctrl+shift+alt+super+a', 'super+alt+shift+ctrl+pageup', 'Alt+A', 'CTRL+SHIFT+PAGEUP', 'alt+F5']) {
      assertAccepted(value);
    }
  });

  it('still accepts null, which registers no shortcut', () => {
    const r = shortcutOf(null);
    assert.deepEqual(r.problems, []);
    assert.equal(r.settings.shortcut, null);
  });

  it('agrees with pi on a duplicated modifier, which pi never matches', () => {
    assert.equal(matchesKey('\x1ba', 'alt+a'), true);
    assert.equal(matchesKey('\x1ba', 'alt+alt+a' as never), false);
    assertAccepted('alt+a');
    assertRejected('alt+alt+a');
  });

  it('reports a key id pi does not parse, and uses the default', () => {
    for (const value of [
      'alt+alt+a',
      'ctrl+',
      '+ctrl',
      'alt+foo',
      'hyper+a',
      'a+b',
      'alt+aa',
      'f0',
      'f13',
      'alt+é',
      'alt+ａ',
      ' alt+a',
      'alt+a ',
      'alt + a',
      'alt+a/ctrl+b',
      'alt+a\n',
      'x'.repeat(1_000),
    ]) {
      assertRejected(value);
    }
  });

  it('reports a non-ASCII shortcut that lowercases to an ASCII key id, and uses the default', () => {
    // KELVIN SIGN lowercases to an ASCII k, so a check after lowercasing would accept it.
    for (const value of ['alt+\u212a', 'ALT+\u212A', 'ctrl+alt+\u212a', '\u212a']) assertRejected(value);
  });

  it('reports a shortcut with terminal controls, and uses the default', () => {
    for (const value of [
      'alt+a\x1b[2J',
      '\x1b]52;c;SGVsbG8=\x07',
      'alt+\x1b]8;;https://example.com\x07a',
      'alt+a\x9b2J',
      '\x9d0;title\x9c',
      'alt+a\x07',
      'alt+a\r',
      '\x1b',
    ]) {
      assertRejected(value);
    }
  });

  it('reports a shortcut that is not a string or null, and uses the default', () => {
    for (const value of [3, true, {}, ['alt+a'], '']) assertRejected(value);
  });

  it('keeps the problem free of the rejected value and of controls', () => {
    const [problem] = shortcutOf('alt+a\x1b]52;c;SGVsbG8=\x07').problems;
    assert.equal(problem, PROBLEM);
    assert.doesNotMatch(problem!, CONTROL);
  });
});
