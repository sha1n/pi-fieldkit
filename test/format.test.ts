import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compactCount, formatDuration } from '../lib/format.ts';

describe('compactCount', () => {
  it('keeps one decimal while the rounded mantissa is below 10 and moves to M at 1000k', () => {
    const cases: [number, string][] = [
      [0, '0'],
      [999, '999'],
      [1000, '1.0k'],
      [1500, '1.5k'],
      [9_949, '9.9k'],
      [9_999, '10k'],
      [12_345, '12k'],
      [999_499, '999k'],
      [999_600, '1.0M'],
      [1_500_000, '1.5M'],
      [9_960_000, '10M'],
      [10_000_000, '10M'],
    ];
    assert.deepEqual(
      cases.map(([n]) => compactCount(n)),
      cases.map(([, s]) => s),
    );
  });

  it('rounds ties half up from the integer count', () => {
    const cases: [number, string][] = [
      [1_050, '1.1k'],
      [9_949, '9.9k'],
      [9_950, '10k'],
      [99_950, '100k'],
      [999_500, '1.0M'],
      [9_950_000, '10M'],
    ];
    assert.deepEqual(
      cases.map(([n]) => compactCount(n)),
      cases.map(([, s]) => s),
    );
  });
});

describe('formatDuration', () => {
  it('pads minutes and seconds', () => {
    const cases: [number, string][] = [
      [0, '0s'],
      [999, '0s'],
      [4_000, '4s'],
      [64_000, '1m04s'],
      [3_600_000, '1h00m'],
      [7_500_000, '2h05m'],
    ];
    assert.deepEqual(
      cases.map(([ms]) => formatDuration(ms)),
      cases.map(([, s]) => s),
    );
  });
});
