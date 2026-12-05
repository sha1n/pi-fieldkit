import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { singleLine, stripControlChars, stripControlCharsByLine } from '../lib/terminal.ts';

describe('stripControlChars', () => {
  it('removes C0 controls, DEL and C1 controls', () => {
    assert.equal(stripControlChars('a\x00b\x1b[31mc\x1fd\x7fe\x80f\x9b2Jg\x9fh\n\t'), 'ab[31mcdef2Jgh');
  });

  it('removes an OSC 8 hyperlink sequence introducer', () => {
    assert.equal(stripControlChars('\x1b]8;;https://evil\x07x\x1b]8;;\x07'), ']8;;https://evilx]8;;');
  });

  it('keeps printable ASCII and other Unicode unchanged', () => {
    const text = 'repo/wt-1 ~ \u00a0\u00e9\u2713\u{1f600}';
    assert.equal(stripControlChars(text), text);
  });
});

describe('singleLine', () => {
  it('collapses whitespace runs, newlines included, to one space before removing controls', () => {
    assert.equal(singleLine('  a\nb\r\n\tc\x1b[2Jd  '), 'a b c[2Jd');
  });
});

describe('stripControlCharsByLine', () => {
  it('removes controls and keeps line breaks', () => {
    assert.equal(stripControlCharsByLine('a\x1bb\r\nc\x07d\ne'), 'ab\ncd\ne');
  });

  it('removes tabs by default', () => {
    assert.equal(stripControlCharsByLine('a\tb'), 'ab');
  });

  it('keeps tabs when asked, and still removes other controls', () => {
    assert.equal(stripControlCharsByLine('\tcode\x1b[2J\r\n\t\tmore\x07', { keepTabs: true }), '\tcode[2J\n\t\tmore');
  });
});
