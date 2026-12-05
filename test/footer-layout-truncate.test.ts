import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { layoutFooter, type FooterInput, type Span } from '../extensions/footer/layout.ts';

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;
const ZERO_WIDTH = /[\p{Mn}\p{Me}\u200b-\u200f\u2060\ufeff]/u;
const cells = (text: string) => {
  let width = 0;
  for (const char of text) width += ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
  return width;
};

function input(overrides: Partial<FooterInput>): FooterInput {
  return {
    folder: 'repo',
    where: ['● PR #9'],
    usage: [],
    others: [],
    contextTokens: 20_000,
    contextPercent: 10,
    contextWindow: 200_000,
    stats: '',
    cost: '',
    model: 'm',
    ...overrides,
  };
}

const line1 = (i: FooterInput, width: number) => layoutFooter(i, width, cells)[0].map((s: Span) => [s.role, s.text]);

describe('layoutFooter left truncation', () => {
  it('measures a long span in one pass, not once per prefix', () => {
    const folder = 'x'.repeat(6000);
    let measured = 0;
    const counting = (text: string) => {
      measured += [...text].length;
      return cells(text);
    };

    const lines = layoutFooter(input({ folder }), 3000, counting);

    assert.equal(cells(lines[0].map((s) => s.text).join('')), 3000);
    // Whole-span measurements across the shrink steps are linear in the input; measuring each prefix is quadratic.
    assert.ok(measured <= 20 * folder.length, `measured ${measured} characters to lay out a ${folder.length}-character folder`);
  });

  // The cut lands where it does today.
  it('cuts before a wide character that would overflow', () => {
    const folder = `ab${'漢字'.repeat(20)}`;
    assert.deepEqual(line1(input({ folder }), 31), [
      ['folder', 'ab漢字漢字漢字漢字漢'],
      ['folder', '…'],
      ['plain', '   '],
      ['raw', '● PR #9'],
    ]);
    assert.deepEqual(line1(input({ folder }), 32), [
      ['folder', 'ab漢字漢字漢字漢字漢字'],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', '● PR #9'],
    ]);
  });

  it('keeps a combining mark with the character before the cut', () => {
    const folder = 'e\u0301'.repeat(40);
    assert.deepEqual(line1(input({ folder, branch: 'b' }), 30), [
      ['folder', 'e\u0301'.repeat(20)],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', '● PR #9'],
    ]);
  });

  it('never splits an emoji from its variation selector', () => {
    // As in pi-tui: a heart with U+FE0F is an emoji two cells wide; a bare heart is one cell.
    const graphemes = (text: string) => {
      let width = 0;
      for (const { segment } of new Intl.Segmenter().segment(text)) width += segment.includes('\ufe0f') ? 2 : cells(segment);
      return width;
    };
    const folder = '❤️'.repeat(30);
    const line = (width: number) => layoutFooter(input({ folder }), width, graphemes)[0].map((s: Span) => [s.role, s.text]);

    assert.deepEqual(line(31), [
      ['folder', '❤️'.repeat(10)],
      ['folder', '…'],
      ['plain', '   '],
      ['raw', '● PR #9'],
    ]);
    assert.deepEqual(line(32), [
      ['folder', '❤️'.repeat(11)],
      ['folder', '…'],
      ['plain', '  '],
      ['raw', '● PR #9'],
    ]);
  });

  it('cuts a wide branch after the folder', () => {
    const branch = `feature-${'枝'.repeat(30)}`;
    assert.deepEqual(line1(input({ folder: 'ok', branch }), 33), [
      ['folder', 'ok'],
      ['plain', '  '],
      ['branch', '⎇ feature-枝…枝枝枝'],
      ['branch', '…'],
      ['plain', '  '],
      ['raw', '● PR #9'],
    ]);
  });
});
