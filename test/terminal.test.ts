import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hyperlink, MAX_HYPERLINK_TARGET_LENGTH, singleLine, stripControlChars, stripControlCharsByLine } from '../lib/terminal.ts';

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

describe('hyperlink', () => {
  const link = (url: string) => `\x1b]8;;${url}\x1b\\PR\x1b]8;;\x1b\\`;

  it('wraps the text in an OSC 8 link to an https URL', () => {
    assert.equal(hyperlink('PR', 'https://github.com/o/r/pull/1234'), link('https://github.com/o/r/pull/1234'));
  });

  it('returns the text alone for a target that is not an https URL', () => {
    for (const target of [
      'http://github.com/o/r/pull/1234',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'not a url',
      '',
      undefined,
      42,
      { href: 'https://github.com' },
    ]) {
      assert.equal(hyperlink('PR', target), 'PR', String(target));
    }
  });

  it('returns the text alone for a target containing control characters', () => {
    for (const target of [
      'https://github.com/o/r/pull/1\x1b]8;;\x07',
      'https://github.com/\x9bo',
      'https://github.com/o\x7f',
      'https://x/\x1b\\',
    ]) {
      assert.equal(hyperlink('PR', target), 'PR', JSON.stringify(target));
    }
  });

  it("returns the text alone for a target longer than pi-tui's hyperlink cap", () => {
    const long = `https://github.com/${'a'.repeat(MAX_HYPERLINK_TARGET_LENGTH)}`;
    assert.equal(hyperlink('PR', long), 'PR');
    const fits = `https://github.com/${'a'.repeat(MAX_HYPERLINK_TARGET_LENGTH - 'https://github.com/'.length)}`;
    assert.equal(hyperlink('PR', fits), link(fits));
  });
});
