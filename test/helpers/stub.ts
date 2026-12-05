export interface StubOptions<T> {
  /**
   * Members that read as `undefined` and that `in` reports missing, for code under test that reads an
   * optional (or, at runtime, possibly missing) member directly rather than probing with `in`.
   */
  absent?: readonly (keyof T)[];
}

/**
 * A typed stand-in for a large interface `T`, such as pi's `ExtensionAPI` or `ExtensionContext`.
 * Every member given in `members` is checked against `T`, so a change to pi's signature for a member
 * a test fakes fails to compile. Reading any other member throws, naming the stand-in, so a test
 * cannot silently depend on a member it did not fake; a member listed in `absent` reads as `undefined`.
A member both given in `members` and listed in `absent` throws, as the stand-in cannot be both.
 * `in` reports only the members given, so code that probes with `in` sees every other member as missing.
 *
 * The single cast is the point: `T` has members (and, for classes, private fields) no test needs,
 * and the throwing proxy stands in for them.
 */
export function stub<T extends object>(name: string, members: Partial<T> = {}, { absent = [] }: StubOptions<T> = {}): T {
  const conflict = absent.find((key) => key in members);
  if (conflict !== undefined) throw new Error(`${name}.${String(conflict)} is both faked and listed as absent`);
  const missing = new Set<PropertyKey>(absent);
  return new Proxy(members, {
    get(target, prop, receiver) {
      if (prop in target || typeof prop === 'symbol' || prop === 'then') return Reflect.get(target, prop, receiver);
      if (missing.has(prop)) return undefined;
      throw new Error(`${name}.${prop} was read, but the test did not fake it`);
    },
  }) as T;
}
