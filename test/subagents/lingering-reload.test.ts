import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

type Lingering = typeof import('../../extensions/subagents/lingering.ts');

const MODULE = new URL('../../extensions/subagents/lingering.ts', import.meta.url).href;
// A distinct query makes Node evaluate the module again, as pi's /reload does with its module cache off.
const load = (generation: number) => import(`${MODULE}?generation=${generation}`) as Promise<Lingering>;

describe('lingering reservations across a module reload (#29)', () => {
  it('a child tracked by one module evaluation is counted, and released, in another', async () => {
    const before = await load(1);
    const after = await load(2);
    assert.notEqual(before.trackLingering, after.trackLingering, 'two independent evaluations');
    const base = after.lingeringCount();

    let exit!: () => void;
    before.trackLingering(987_654, new Promise<void>((resolve) => (exit = resolve)));
    assert.equal(after.lingeringCount(), base + 1, 'the reloaded module sees the reservation');

    let released = 0;
    after.onLingeringExit(() => released++);
    exit();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(after.lingeringCount(), base);
    assert.equal(released, 1, 'the reloaded module is told of the exit');
  });
});
