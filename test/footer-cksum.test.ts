import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cksum } from '../extensions/footer/cksum.ts';

// Expected values come from `printf %s "<name>" | cksum` (POSIX cksum, no trailing newline).
const cases: [string, number][] = [
  ['', 4294967295],
  ['a', 1220704766],
  ['Claude X', 3254744438],
  ['Opus 4.1', 4077287445],
  ['GPT-5 Codex', 3021173558],
  ['Gemini 2.5 Pro', 3953163048],
  ['Grok 4', 4064529047],
  ['Qwen3 Coder', 180102315],
  ['Modèle façade', 1006396221],
  ['模型-测试', 1223186570],
  ['🤖 bot', 3070449785],
  // 255 and 256 bytes: the length suffix grows from one byte to two.
  ['a'.repeat(255), 325133292],
  ['a'.repeat(256), 3916537103],
];

describe('footer cksum', () => {
  for (const [input, expected] of cases) {
    it(`matches POSIX cksum for ${JSON.stringify(input)}`, () => {
      assert.equal(cksum(input), expected);
    });
  }

  it('returns an unsigned 32-bit integer', () => {
    for (const [input] of cases) {
      const value = cksum(input);
      assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, `${input}: ${value}`);
    }
  });
});
