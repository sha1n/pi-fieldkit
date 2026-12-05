/**
 * Reads a value through a callback so TypeScript drops a narrowing that an earlier assertion applied
 * to the same reference. TS does not invalidate property narrowing when a method call mutates the
 * object (microsoft/TypeScript#9998), so after `assert.equal(x.error, undefined); x.push(...)` it
 * still types `x.error` as `undefined`.
 */
export function current<T>(read: () => T): T {
  return read();
}
