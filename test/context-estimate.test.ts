import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ContextUsage } from '@earendil-works/pi-coding-agent';
import { contextEstimate, type EstimateContext } from '../lib/context-estimate.ts';
import { stub } from './helpers/stub.ts';
import type { RuntimeSession } from './helpers/session.ts';

type Model = NonNullable<EstimateContext['model']>;

function session() {
  const revision = { leafId: 'e1' as string | null, count: 1 };
  const manager = stub<RuntimeSession>('sessionManager', { getLeafId: () => revision.leafId, getEntryCount: () => revision.count });
  return { manager, revision };
}

function model(members: Pick<Model, 'provider' | 'id'> & Partial<Model>, absent: readonly (keyof Model)[] = []): Model {
  return stub<Model>('model', { api: 'anthropic-messages', ...members }, { absent });
}

const TEN = { tokens: 100, contextWindow: 1000, percent: 10 };

function context(usage: ContextUsage | undefined) {
  const state = { calls: 0, usage };
  const { manager, revision } = session();
  const ctx: EstimateContext = {
    sessionManager: manager,
    model: model({ provider: 'anthropic', id: 'opus', contextWindow: 1000 }),
    getContextUsage() {
      state.calls++;
      return state.usage;
    },
  };
  return { ctx, state, revision };
}

type Fixture = ReturnType<typeof context>;

describe('contextEstimate', () => {
  it('returns the usage pi reports', () => {
    const { ctx } = context({ tokens: 250, contextWindow: 1000, percent: 25 });
    assert.deepEqual(contextEstimate(ctx), { tokens: 250, contextWindow: 1000, percent: 25 });
  });

  it('computes once per revision and returns the cached value on repeat calls', () => {
    const { ctx, state } = context(TEN);
    const first = contextEstimate(ctx);
    state.usage = { tokens: 999, contextWindow: 1000, percent: 99.9 };
    assert.equal(contextEstimate(ctx), first);
    assert.equal(contextEstimate(ctx), first);
    assert.equal(state.calls, 1);
  });

  it('caches an unavailable estimate too', () => {
    const { ctx, state } = context(undefined);
    assert.equal(contextEstimate(ctx), undefined);
    assert.equal(contextEstimate(ctx), undefined);
    assert.equal(state.calls, 1);
  });

  for (const [name, change] of [
    [
      'leaf id',
      (f: Fixture) => {
        f.revision.leafId = 'e2';
      },
    ],
    [
      'entry count',
      (f: Fixture) => {
        f.revision.count = 2;
      },
    ],
    [
      'model provider',
      (f: Fixture) => {
        f.ctx.model = model({ provider: 'openai', id: 'opus', contextWindow: 1000 });
      },
    ],
    [
      'model id',
      (f: Fixture) => {
        f.ctx.model = model({ provider: 'anthropic', id: 'sonnet', contextWindow: 1000 });
      },
    ],
    [
      'model context window',
      (f: Fixture) => {
        f.ctx.model = model({ provider: 'anthropic', id: 'opus', contextWindow: 2000 });
      },
    ],
    [
      'model context window in place',
      (f: Fixture) => {
        f.ctx.model!.contextWindow = 2000;
      },
    ],
  ] as const) {
    it(`recomputes when the ${name} changes`, () => {
      const fixture = context(TEN);
      const { ctx, state } = fixture;
      contextEstimate(ctx);
      change(fixture);
      const next = { tokens: 300, contextWindow: 1000, percent: 30 };
      state.usage = next;
      assert.deepEqual(contextEstimate(ctx), next);
      assert.equal(state.calls, 2);
      assert.deepEqual(contextEstimate(ctx), next);
      assert.equal(state.calls, 2);
    });
  }

  it('recomputes for a replaced session manager with the same leaf and entry count', () => {
    const { ctx, state } = context(TEN);
    contextEstimate(ctx);
    ctx.sessionManager = session().manager;
    const next = { tokens: 500, contextWindow: 1000, percent: 50 };
    state.usage = next;
    assert.deepEqual(contextEstimate(ctx), next);
    assert.equal(state.calls, 2);
  });

  it('shares the cache across context objects that wrap the same session', () => {
    const a = context(TEN);
    const b = context({ tokens: 1, contextWindow: 1000, percent: 0.1 });
    b.ctx.sessionManager = a.ctx.sessionManager;
    const first = contextEstimate(a.ctx);
    assert.equal(contextEstimate(b.ctx), first);
    assert.equal(b.state.calls, 0);
  });

  it('tolerates a missing model', () => {
    const { ctx, state } = context(TEN);
    ctx.model = undefined;
    assert.deepEqual(contextEstimate(ctx), state.usage);
    contextEstimate(ctx);
    assert.equal(state.calls, 1);
  });

  it('computes uncached when the model has no context window to key on', () => {
    const { ctx, state } = context(TEN);
    ctx.model = model({ provider: 'virtual', id: 'auto' }, ['contextWindow']);
    assert.deepEqual(contextEstimate(ctx), TEN);
    assert.deepEqual(contextEstimate(ctx), TEN);
    assert.equal(state.calls, 2);
  });

  it('computes uncached when the session manager has no entry count', () => {
    const { ctx, state } = context(TEN);
    // contextEstimate probes with `in`, which reports a member the stub was not given as missing.
    ctx.sessionManager = stub<EstimateContext['sessionManager']>('sessionManager', { getLeafId: () => 'e1' });
    assert.deepEqual(contextEstimate(ctx), TEN);
    assert.deepEqual(contextEstimate(ctx), TEN);
    assert.equal(state.calls, 2);
  });

  for (const contextWindow of [0, 2000]) {
    it(`computes uncached for a virtual model declaring a ${contextWindow} context window`, () => {
      const { ctx, state } = context(TEN);
      ctx.model = model({ provider: 'router', id: 'auto', api: 'pi-virtual', contextWindow });
      assert.deepEqual(contextEstimate(ctx), TEN);
      assert.deepEqual(contextEstimate(ctx), TEN);
      assert.equal(state.calls, 2);
    });
  }
});
