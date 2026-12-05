import type { ContextUsage, ExtensionContext } from '@earendil-works/pi-coding-agent';

export type EstimateContext = Pick<ExtensionContext, 'sessionManager' | 'model' | 'getContextUsage'>;

interface CachedEstimate {
  leafId: string | null;
  entryCount: number;
  provider: string | undefined;
  modelId: string | undefined;
  contextWindow: number | undefined;
  usage: ContextUsage | undefined;
}

// pi's VIRTUAL_MODEL_API, which its package entry point does not export.
const VIRTUAL_MODEL_API = 'pi-virtual';

const cache = new WeakMap<object, CachedEstimate>();

/**
 * pi's context usage estimate for the session's current revision. `getContextUsage()` walks the session, so the
 * result is shared by every caller until the leaf, the entry count, or the selected model or its context window
 * changes. It is computed uncached when the revision or the model's limits are not visible.
 */
export function contextEstimate(ctx: EstimateContext): ContextUsage | undefined {
  const session = ctx.sessionManager;
  const model = ctx.model;
  // getEntryCount() exists on pi's runtime session manager but not on its ReadonlySessionManager type. A virtual
  // model takes its limits from the routed physical model in the live catalog, which this helper cannot see.
  if (
    !('getEntryCount' in session) ||
    typeof session.getEntryCount !== 'function' ||
    (model && (model.api === VIRTUAL_MODEL_API || typeof model.contextWindow !== 'number'))
  ) {
    return ctx.getContextUsage();
  }
  const key: Omit<CachedEstimate, 'usage'> = {
    leafId: session.getLeafId(),
    entryCount: session.getEntryCount(),
    provider: model?.provider,
    modelId: model?.id,
    contextWindow: model?.contextWindow,
  };
  const cached = cache.get(session);
  if (cached && sameRevision(cached, key)) return cached.usage;
  const usage = ctx.getContextUsage();
  cache.set(session, { ...key, usage });
  return usage;
}

function sameRevision(a: Omit<CachedEstimate, 'usage'>, b: Omit<CachedEstimate, 'usage'>): boolean {
  return (
    a.leafId === b.leafId &&
    a.entryCount === b.entryCount &&
    a.provider === b.provider &&
    a.modelId === b.modelId &&
    a.contextWindow === b.contextWindow
  );
}
