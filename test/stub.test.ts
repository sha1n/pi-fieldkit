import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { stub } from './helpers/stub.ts';

interface Shape {
  color?: string;
  size?: number;
}

describe('stub', () => {
  it('throws when a member is both faked and listed as absent', () => {
    assert.throws(() => stub<Shape>('shape', { color: 'red' }, { absent: ['size', 'color'] }), {
      message: 'shape.color is both faked and listed as absent',
    });
  });
});
