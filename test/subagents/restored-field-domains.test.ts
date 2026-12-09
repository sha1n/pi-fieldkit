import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { SUBAGENT_RUN_ENTRY, createRegistry, type Registry } from '../../extensions/subagents/registry.ts';
import { asSpawn } from './fixtures/fake-child.ts';
import { registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { createLiveRuns } = await import('../../extensions/subagents/ui/live-runs.ts');

/** How far past the restore time a restored timestamp may lie: clocks of the writing and reading process may differ. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** The restore time the registry reads from `runDefaults.now`; fixed so that the skew boundary is exact. */
const RESTORED_AT = 1_800_000_000_000;

const tempDirs: string[] = [];
const registries: Registry[] = [];

after(async () => {
  await Promise.allSettled(registries.map((registry) => registry.shutdown()));
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A registry that only restores: nothing here is resumed, so no child is ever resolved or spawned. */
function restoring(): Registry {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'restored-field-domains-')));
  tempDirs.push(dir);
  const registry = createRegistry({
    maxConcurrent: 4,
    resolveChild: () => {
      throw new Error('no child is resolved by a restore');
    },
    runDefaults: {
      spawn: asSpawn(() => {
        throw new Error('no child is spawned by a restore');
      }),
      systemPromptDir: dir,
      sessionDir: dir,
      requestTimeoutMs: 2_000,
      abortGraceMs: 2_000,
      stdinCloseGraceMs: 200,
      sigtermGraceMs: 200,
      now: () => RESTORED_AT,
    },
    appendEntry: () => {},
    notify: () => {},
    isCurrent: () => true,
  });
  registries.push(registry);
  return registry;
}

/** A valid record with id `agentId`, unless `data` says otherwise. */
function entry(agentId: string, data: Record<string, unknown> = {}) {
  return {
    type: 'custom',
    customType: SUBAGENT_RUN_ENTRY,
    data: {
      agentId,
      type: 'general-purpose',
      description: 'A restored run',
      background: false,
      status: 'completed',
      model: 'stub/model',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
      turns: 3,
      startedAt: RESTORED_AT - 60_000,
      endedAt: RESTORED_AT - 30_000,
      ...data,
    },
  };
}

function restoreOne(data: Record<string, unknown>) {
  const registry = restoring();
  registry.restore([entry('abc123', data)]);
  const view = registry.get('abc123');
  assert.ok(view, 'the record is restored; only the invalid field falls back');
  return view;
}

const show = (value: number) => (Object.is(value, -0) ? '-0' : String(value));

describe('a restored turn count outside its domain', () => {
  for (const turns of [-1, -0, 0.5, 2.5, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 1e300]) {
    it(`falls back to 0 for ${show(turns)}`, () => {
      const view = restoreOne({ turns });
      assert.ok(Object.is(view.turns, 0), `turns restored as ${show(view.turns)}`);
    });
  }

  for (const turns of [0, 1, 42, Number.MAX_SAFE_INTEGER]) {
    it(`is kept when it is the safe non-negative integer ${turns}`, () => {
      assert.equal(restoreOne({ turns }).turns, turns);
    });
  }
});

describe('a restored timestamp outside its domain', () => {
  const invalid: Array<[string, number]> = [
    ['negative', -1],
    ['far in the past', -8.64e15],
    ['one millisecond past the allowed clock skew', RESTORED_AT + CLOCK_SKEW_MS + 1],
    ['an hour after the restore', RESTORED_AT + 3_600_000],
    ['the largest safe integer', Number.MAX_SAFE_INTEGER],
    ['the largest number', Number.MAX_VALUE],
  ];
  for (const field of ['startedAt', 'endedAt'] as const) {
    for (const [what, value] of invalid) {
      it(`drops ${field} when it is ${what}`, () => {
        assert.equal(restoreOne({ [field]: value })[field], undefined);
      });
    }

    const valid: Array<[string, number]> = [
      ['0', 0],
      ['a legacy small value', 1_000],
      ['a past date', 1_700_000_000_000],
      ['the restore time', RESTORED_AT],
      ['exactly at the allowed clock skew', RESTORED_AT + CLOCK_SKEW_MS],
    ];
    for (const [what, value] of valid) {
      it(`keeps ${field} when it is ${what}`, () => {
        assert.equal(restoreOne({ [field]: value })[field], value);
      });
    }
  }

  it('drops only the invalid timestamp and keeps the rest of the record', () => {
    const view = restoreOne({ startedAt: 1_000, endedAt: RESTORED_AT + 3_600_000, turns: 4 });
    assert.equal(view.startedAt, 1_000);
    assert.equal(view.endedAt, undefined);
    assert.equal(view.turns, 4);
    assert.equal(view.state, 'completed');
  });
});

describe('the agents widget over restored runs', () => {
  it('does not show an ended run whose restored end time lies in the future', () => {
    const registry = restoring();
    registry.restore([
      entry('future', { endedAt: RESTORED_AT + 3_600_000 }),
      entry('recent', { endedAt: RESTORED_AT - 1_000 }),
      entry('older', { endedAt: RESTORED_AT - 3_600_000 }),
    ]);
    const tracker = createLiveRuns({ registry, now: () => RESTORED_AT, onChange: () => {} });
    try {
      assert.deepEqual(
        tracker.runs().map((run) => run.agentId),
        ['recent'],
      );
    } finally {
      tracker.dispose();
    }
  });

  it('does not show an ended run whose restored end time is accepted within the clock skew but still lies ahead', () => {
    const registry = restoring();
    registry.restore([
      entry('ahead1', { endedAt: RESTORED_AT + 60_000 }),
      entry('ahead5', { endedAt: RESTORED_AT + CLOCK_SKEW_MS }),
      entry('ahead0', { endedAt: RESTORED_AT + 1 }),
      entry('now', { endedAt: RESTORED_AT }),
    ]);
    assert.equal(registry.get('ahead5')?.endedAt, RESTORED_AT + CLOCK_SKEW_MS, 'the end time is accepted');
    const tracker = createLiveRuns({ registry, now: () => RESTORED_AT, onChange: () => {} });
    try {
      assert.deepEqual(
        tracker.runs().map((run) => run.agentId),
        ['now'],
        'only an end time at or before now counts as recent',
      );
    } finally {
      tracker.dispose();
    }
  });
});
