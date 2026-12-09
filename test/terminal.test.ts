import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  hyperlink,
  MAX_HYPERLINK_TARGET_LENGTH,
  singleLine,
  stripAnsi,
  stripControlChars,
  stripControlCharsByLine,
  stripDisallowedHyperlinks,
  stripHyperlinks,
} from '../lib/terminal.ts';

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

describe('stripDisallowedHyperlinks', () => {
  const ST = '\x1b\\';
  const BEL = '\x07';
  const HTTPS = 'https://example.com/a';

  it('returns a line without hyperlinks unchanged', () => {
    assert.equal(stripDisallowedHyperlinks(''), '');
    assert.equal(stripDisallowedHyperlinks('plain text'), 'plain text');
  });

  it('keeps an allowed https: link, its label and its closing sequence', () => {
    for (const end of [ST, BEL]) {
      const line = `a \x1b]8;;${HTTPS}${end}label\x1b]8;;${end} b`;
      assert.equal(stripDisallowedHyperlinks(line), line);
    }
  });

  it('removes a file: opener terminated by ST or BEL, keeping the label and the closing sequence', () => {
    for (const end of [ST, BEL]) {
      assert.equal(stripDisallowedHyperlinks(`a \x1b]8;;file:///etc/passwd${end}label\x1b]8;;${end} b`), `a label\x1b]8;;${end} b`);
    }
  });

  it('removes a file: opener whose parameters carry an id', () => {
    assert.equal(stripDisallowedHyperlinks(`\x1b]8;id=x:y;file:///etc/passwd${ST}label\x1b]8;;${ST}`), `label\x1b]8;;${ST}`);
  });

  it('keeps an https: opener whose parameters carry an id', () => {
    const line = `\x1b]8;id=x;${HTTPS}${ST}label\x1b]8;;${ST}`;
    assert.equal(stripDisallowedHyperlinks(line), line);
  });

  it('removes an opener without the parameter separator', () => {
    assert.equal(stripDisallowedHyperlinks(`\x1b]8;${HTTPS}${ST}label`), 'label');
  });

  it('removes an unterminated opener to the end of the line', () => {
    assert.equal(stripDisallowedHyperlinks(`before \x1b]8;;file:///etc/passwd label after`), 'before ');
    assert.equal(stripDisallowedHyperlinks(`before \x1b]8;;${HTTPS} label after`), 'before ');
  });

  it('removes an opener whose target hides a second opener', () => {
    assert.equal(stripDisallowedHyperlinks(`\x1b]8;;file:///x\x1b]8;;${HTTPS}${ST}label\x1b]8;;${ST}`), `label\x1b]8;;${ST}`);
  });

  it('removes an opener whose target carries a C1 string terminator', () => {
    assert.equal(stripDisallowedHyperlinks(`\x1b]8;;${HTTPS}\x9c${ST}label`), 'label');
    assert.equal(stripDisallowedHyperlinks(`\x1b]8;;file:///x\x9chttps://e.com/${ST}label`), 'label');
  });

  it('filters each opener of a line on its own', () => {
    const line = `\x1b]8;;${HTTPS}${ST}ok\x1b]8;;${ST} \x1b]8;;javascript:alert(1)${BEL}bad\x1b]8;;${BEL} \x1b]8;;HTTPS://example.com/b${ST}up\x1b]8;;${ST}`;
    assert.equal(
      stripDisallowedHyperlinks(line),
      `\x1b]8;;${HTTPS}${ST}ok\x1b]8;;${ST} bad\x1b]8;;${BEL} \x1b]8;;HTTPS://example.com/b${ST}up\x1b]8;;${ST}`,
    );
  });
});

describe('stripHyperlinks', () => {
  const ST = '\x1b\\';
  const BEL = '\x07';
  const open = (target: string, end: string) => `\x1b]8;;${target}${end}`;
  const close = (end: string) => `\x1b]8;;${end}`;

  it('returns a line without hyperlinks unchanged', () => {
    assert.equal(stripHyperlinks(''), '');
    assert.equal(stripHyperlinks('plain src/a.ts'), 'plain src/a.ts');
  });

  it('removes an ST-terminated link and keeps its label', () => {
    assert.equal(stripHyperlinks(`read ${open('file:///work/a.ts', ST)}a.ts${close(ST)} done`), 'read a.ts done');
  });

  it('removes a BEL-terminated link and keeps its label', () => {
    assert.equal(stripHyperlinks(`read ${open('file:///work/a.ts', BEL)}a.ts${close(BEL)} done`), 'read a.ts done');
  });

  it('removes a link whose opener and closer use different terminators', () => {
    assert.equal(stripHyperlinks(`${open('file:///a', BEL)}a${close(ST)}|${open('file:///b', ST)}b${close(BEL)}`), 'a|b');
  });

  it('removes a link with parameters before the target', () => {
    assert.equal(stripHyperlinks(`\x1b]8;id=x:y;file:///a${ST}a${close(ST)}`), 'a');
  });

  it('drops an unterminated opener to the end of the line', () => {
    assert.equal(stripHyperlinks(`kept \x1b]8;;file:///a.ts label tail`), 'kept ');
    assert.equal(stripHyperlinks(`kept ${open('file:///a', ST)}a${close(ST)} then \x1b]8;;file:///b`), 'kept a then ');
    assert.equal(stripHyperlinks('kept \x1b]8;'), 'kept ');
  });

  it('treats a lone ESC inside the target as part of the sequence, not as ST', () => {
    assert.equal(stripHyperlinks(`${open('file:///a\x1bx', ST)}a${close(ST)}`), 'a');
  });

  it('removes adjacent and nested links', () => {
    const a = `${open('file:///a', ST)}a${close(ST)}`;
    const b = `${open('file:///b', BEL)}b${close(BEL)}`;
    assert.equal(stripHyperlinks(`${a}${b}${a}`), 'aba');
    assert.equal(stripHyperlinks(`${open('file:///outer', ST)}x${open('file:///inner', BEL)}y${close(BEL)}z${close(ST)}`), 'xyz');
    assert.equal(stripHyperlinks(`${open('file:///a', ST)}${open('file:///b', ST)}`), '');
  });

  it('leaves other OSC sequences and SGR styling untouched', () => {
    const styled = `\x1b[38;2;1;2;3mlabel\x1b[39m \x1b]0;title${BEL} \x1b]52;c;SGVsbG8=${ST} \x1b]80;x${BEL} \x1b]8x`;
    assert.equal(stripHyperlinks(styled), styled);
    assert.equal(
      stripHyperlinks(`\x1b[1m${open('file:///a', ST)}\x1b[36ma\x1b[39m${close(ST)}\x1b[22m`),
      '\x1b[1m\x1b[36ma\x1b[39m\x1b[22m',
    );
  });

  it('strips a megabyte of unterminated openers in linear time', () => {
    const openers = '\x1b]8;'.repeat(256 * 1024);
    const started = performance.now();
    assert.equal(stripHyperlinks(`head ${openers}`), 'head ');
    assert.equal(stripHyperlinks(`head ${'\x1b]8;;x\x07'.repeat(128 * 1024)}tail`), 'head tail');
    // A quadratic scan of this input takes minutes; a linear one takes milliseconds.
    assert.ok(performance.now() - started < 2_000, `took ${Math.round(performance.now() - started)} ms`);
  });
});

describe('stripAnsi', () => {
  it('returns text without escape sequences unchanged', () => {
    for (const text of ['', 'plain text', 'tab\tand\nnewline', 'brackets [31m and ]0; without ESC', 'emoji 👍 and ü'])
      assert.equal(stripAnsi(text), text);
  });

  it('removes SGR sequences and keeps the text', () => {
    assert.equal(stripAnsi('\x1b[31mred\x1b[0m \x1b[1;38;5;208mbold\x1b[22;39m \x1b[38;2;1;2;3mrgb\x1b[m'), 'red bold rgb');
  });

  it('removes cursor, erase, private-mode and intermediate-byte CSI sequences', () => {
    assert.equal(stripAnsi('a\x1b[2Jb\x1b[Hc\x1b[10;5Hd\x1b[?25le\x1b[?2026hf\x1b[2 qg\x1b[Kh'), 'abcdefgh');
  });

  it('removes the 8-bit CSI introducer form', () => {
    assert.equal(stripAnsi('a\x9b31mred\x9b0m b\x9b2J'), 'ared b');
  });

  it('removes OSC strings terminated by BEL', () => {
    assert.equal(stripAnsi('a\x1b]0;title\x07b\x1b]8;;https://x\x07link\x1b]8;;\x07c'), 'ablinkc');
  });

  it('removes OSC strings terminated by ST, in both its 7-bit and 8-bit forms', () => {
    assert.equal(stripAnsi('a\x1b]52;c;SGVsbG8=\x1b\\b\x1b]2;t\x9cc'), 'abc');
  });

  it('removes the 8-bit OSC introducer form', () => {
    assert.equal(stripAnsi('a\x9d0;title\x07b\x9d8;;https://x\x1b\\link\x9d8;;\x9cc'), 'ablinkc');
  });

  it('leaves an incomplete CSI sequence for the control-character filter', () => {
    assert.equal(stripAnsi('a\x1b[31'), 'a\x1b[31');
    assert.equal(stripAnsi('a\x9b'), 'a\x9b');
    // A control character is not a parameter, intermediate or final byte.
    assert.equal(stripAnsi('a\x1b[3\x01mb'), 'a\x1b[3\x01mb');
  });

  it('leaves an unterminated OSC string and the rest of the text, still removing later CSI sequences', () => {
    assert.equal(stripAnsi('a\x1b]0;title b'), 'a\x1b]0;title b');
    assert.equal(stripAnsi('a\x1b]0;title \x1b[31mred\x1b]2;again\x9d0;more'), 'a\x1b]0;title red\x1b]2;again\x9d0;more');
    assert.equal(stripAnsi('\x1b]0;done\x07a\x1b]0;open'), 'a\x1b]0;open');
  });

  // ESC, intermediate bytes 0x20-0x2F, then a final byte 0x30-0x7E: charset designations, cursor save and restore,
  // keypad modes, resets and index moves. Pi 1.8.0's stripAnsi removed the charset reset `ESC ( B`, so a viewer showed
  // no remnant of it.
  it('removes complete ESC sequences and keeps the text after them', () => {
    assert.equal(stripAnsi('red\x1b(B\x1b[m plain'), 'red plain');
    assert.equal(stripAnsi('a\x1b(Bb\x1b)0c\x1b#8d\x1b7e\x1b8f\x1b=g\x1b>h\x1bci\x1bMj\x1bDk\x1b%Gl\x1b Fm\x1b(%5n'), 'abcdefghijklmn');
  });

  it('leaves an ESC sequence without a final byte for the control-character filter', () => {
    assert.equal(stripAnsi('a\x1b('), 'a\x1b(');
    assert.equal(stripAnsi('a\x1b'), 'a\x1b');
    assert.equal(stripAnsi('a\x1b(\x01b'), 'a\x1b(\x01b');
  });

  // Pi's stripAnsi did not remove these strings either; the control-character filter then removes their ESC bytes.
  it('keeps the payload of DCS, SOS, PM and APC strings', () => {
    for (const [introducer, payload] of [
      ['P', 'q#0'],
      ['X', 'sos-text'],
      ['^', 'pm-text'],
      ['_', 'Ga=T;AAAA'],
    ]) {
      const shown = stripControlChars(stripAnsi(`a\x1b${introducer}${payload}\x1b\\b`));
      assert.ok(shown.startsWith('a') && shown.endsWith('b') && shown.includes(payload), JSON.stringify(shown));
    }
  });

  it('strips a megabyte of adversarial introducers in linear time', () => {
    const inputs = [
      '\x1b]'.repeat(512 * 1024),
      '\x9d0;'.repeat(256 * 1024),
      `${'\x1b]0;'.repeat(128 * 1024)}${'\x1b[31m'.repeat(64 * 1024)}`,
      '\x1b['.repeat(512 * 1024),
      `\x1b[${'1;'.repeat(512 * 1024)}`,
      `${'\x1b[1;2;3'.repeat(128 * 1024)}`,
      '\x1b'.repeat(1024 * 1024),
      '\x1b('.repeat(512 * 1024),
      `\x1b${' '.repeat(1024 * 1024)}`,
      '\x1b \x01'.repeat(256 * 1024),
    ];
    const started = performance.now();
    for (const input of inputs) stripAnsi(input);
    assert.equal(stripAnsi(`${'\x1b[31mx\x1b]0;t\x07'.repeat(64 * 1024)}`), 'x'.repeat(64 * 1024));
    assert.equal(stripAnsi(`${'\x1b(Bx\x1b7'.repeat(64 * 1024)}`), 'x'.repeat(64 * 1024));
    // A quadratic scan of these inputs takes minutes; the limit leaves headroom for coverage on slow CI runners.
    assert.ok(performance.now() - started < 15_000, `took ${Math.round(performance.now() - started)} ms`);
  });
});
