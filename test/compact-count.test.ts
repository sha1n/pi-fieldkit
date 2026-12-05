import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { count } from '../extensions/footer/layout.ts';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';

registerPiStubs();
const { compactCount } = await import('../extensions/subagents/ui/format.ts');
const { formatUsage } = await import('../extensions/subagents/output.ts');

const ROUNDS_TO_A_MILLION = [999_500, 999_600, 999_950];

describe('compact count formatting at the k/M boundary', () => {
  it('footer count renders values that round to 1000k in M', () => {
    assert.deepEqual(ROUNDS_TO_A_MILLION.map(count), ['1.0M', '1.0M', '1.0M']);
    assert.equal(count(999_499), '999k');
  });

  it('footer count drops the decimal once the mantissa rounds to 10', () => {
    assert.equal(count(9_999), '10k');
    assert.equal(count(9_949), '9.9k');
  });

  it('subagents compactCount renders values that round to 1000k in M', () => {
    assert.deepEqual(ROUNDS_TO_A_MILLION.map(compactCount), ['1.0M', '1.0M', '1.0M']);
    assert.equal(compactCount(999_499), '999k');
  });

  it('subagents formatUsage renders token totals that reach 1000k in M', () => {
    assert.equal(formatUsage({ turns: 1, tokens: 999_600, cost: 0 }), '1 turn, 1.0M tokens, $0.00');
    assert.equal(formatUsage({ turns: 1, tokens: 1_500_000, cost: 0 }), '1 turn, 1.5M tokens, $0.00');
  });
});
