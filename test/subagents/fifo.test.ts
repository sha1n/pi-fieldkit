import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFifo } from '../../extensions/subagents/fifo.ts';

const drain = <T>(fifo: { shift(): T | undefined }) => {
  const out: T[] = [];
  for (let next = fifo.shift(); next !== undefined; next = fifo.shift()) out.push(next);
  return out;
};

describe('createFifo', () => {
  it('shifts values in the order they were added', () => {
    const fifo = createFifo<string>();
    for (const value of ['a', 'b', 'c']) fifo.add(value);
    assert.equal(fifo.size, 3);
    assert.deepEqual(drain(fifo), ['a', 'b', 'c']);
    assert.equal(fifo.size, 0);
    assert.equal(fifo.shift(), undefined);
  });

  it('moves a value added again to the back', () => {
    const fifo = createFifo<string>();
    for (const value of ['a', 'b', 'c', 'a']) fifo.add(value);
    assert.equal(fifo.size, 3);
    assert.deepEqual(drain(fifo), ['b', 'c', 'a']);
  });

  it('deletes values anywhere, and reports whether it held them', () => {
    const fifo = createFifo<string>();
    for (const value of ['a', 'b', 'c', 'd']) fifo.add(value);
    assert.equal(fifo.delete('a'), true);
    assert.equal(fifo.delete('c'), true);
    assert.equal(fifo.delete('d'), true);
    assert.equal(fifo.delete('x'), false);
    assert.equal(fifo.has('b'), true);
    assert.equal(fifo.has('a'), false);
    fifo.add('e');
    assert.deepEqual(drain(fifo), ['b', 'e']);
    fifo.add('a');
    assert.deepEqual(drain(fifo), ['a']);
  });

  it('does a constant number of map operations per add, delete, and shift', () => {
    const n = 10_000;
    const values = Array.from({ length: n }, (_, i) => ({ i }));
    const fifo = createFifo<{ i: number }>();
    const original = { get: Map.prototype.get, set: Map.prototype.set, delete: Map.prototype.delete, has: Map.prototype.has };
    let operations = 0;
    for (const key of Object.keys(original) as Array<keyof typeof original>) {
      Object.assign(Map.prototype, {
        [key](this: Map<unknown, unknown>, ...args: unknown[]) {
          operations++;
          return (original[key] as (...a: unknown[]) => unknown).apply(this, args);
        },
      });
    }
    try {
      for (const value of values) fifo.add(value);
      for (let i = 0; i < n; i += 2) fifo.delete(values[i]);
      assert.equal(drain(fifo).length, n / 2);
    } finally {
      Object.assign(Map.prototype, original);
    }
    assert.ok(operations <= 6 * n, `${operations} map operations`);
  });
});
