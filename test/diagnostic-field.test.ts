import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diagnosticField, MAX_DIAGNOSTIC_FIELD_CHARS } from '../scripts/diagnostic.ts';
import { RAW_CONTROL } from './helpers/release-sandbox.ts';

describe('diagnosticField', () => {
  it('caps a field at 500 characters', () => {
    assert.equal(MAX_DIAGNOSTIC_FIELD_CHARS, 500);
  });

  it('keeps plain text as it is', () => {
    assert.equal(diagnosticField('fatal: bad revision'), 'fatal: bad revision');
  });

  it('removes complete escape sequences without leaving their parameters', () => {
    const text =
      '\u001b[31mred\u001b[0m \u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 \u001b]52;c;ZXZpbA==\u001b\\clip \u009b2Jc1 \u001b(Bdone';
    assert.equal(diagnosticField(text), 'red link clip c1 done');
  });

  it('removes C0, C1 and DEL characters', () => {
    // A trailing C1 CSI has no final byte, so it is a lone control character rather than a sequence.
    const result = diagnosticField('a\u0000b\u0007c\u007fd\u0085e\u009cf\u0008g\u009b');
    assert.doesNotMatch(result, RAW_CONTROL);
    assert.equal(result, 'abcdefg');
  });

  it('turns line breaks, tabs and Unicode line separators into single spaces', () => {
    assert.equal(diagnosticField('one\r\ntwo\nthree\rfour\tfive\u2028six\u2029seven'), 'one two three four five six seven');
    assert.equal(diagnosticField('\n\n  padded  \n'), 'padded');
  });

  it('leaves a field of exactly the cap whole', () => {
    const text = 'a'.repeat(MAX_DIAGNOSTIC_FIELD_CHARS);
    assert.equal(diagnosticField(text), text);
  });

  it('cuts a longer field to the cap, the last character being an ellipsis', () => {
    const result = diagnosticField('a'.repeat(MAX_DIAGNOSTIC_FIELD_CHARS + 1));
    assert.equal(result, `${'a'.repeat(MAX_DIAGNOSTIC_FIELD_CHARS - 1)}…`);
    assert.equal(diagnosticField('b'.repeat(1_000_000)).length, MAX_DIAGNOSTIC_FIELD_CHARS);
  });

  it('counts the cap after cleaning, so removed bytes do not use it up', () => {
    assert.equal(diagnosticField(`${'\u001b[0m'.repeat(1000)}visible`), 'visible');
  });

  it('does not split a surrogate pair at the cut', () => {
    const result = diagnosticField(`${'a'.repeat(MAX_DIAGNOSTIC_FIELD_CHARS - 2)}😀😀😀`);
    assert.ok(result.length <= MAX_DIAGNOSTIC_FIELD_CHARS);
    assert.ok(result.endsWith('…'));
    assert.ok(result.isWellFormed(), JSON.stringify(result.slice(-4)));
  });
});
