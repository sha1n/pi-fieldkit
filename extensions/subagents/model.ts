/** A model whose provider has credentials configured, as `ModelRegistry.getAvailable()` reports it. */
export interface RunnableModel {
  provider: string;
  id: string;
}

export interface ModelCatalog {
  /** The provider of the session's current model, preferred for bare ids. */
  sessionProvider: string | undefined;
  available: readonly RunnableModel[];
}

/** On success, `model` is `provider/id`; `provider` and `id` are kept apart because either may contain `/`. */
export type ModelResolution = { ok: true; model: string; provider: string; id: string } | { ok: false; error: string };

/** The most `provider/id` entries a rejection lists. */
export const MAX_LISTED_MODELS = 10;

const LIST_MODELS_HINT = 'Run `pi --list-models` to see every model.';

const qualifiedName = (model: RunnableModel) => `${model.provider}/${model.id}`;

/**
 * Resolves an `Agent` `model` argument to a runnable `provider/id`.
 *
 * An exact `provider/id` match wins; a value that names two runnable models through different `/` splits is
 * rejected as ambiguous. Otherwise the whole value is a bare id (ids may contain `/`): the
 * session provider's model is preferred, then a model only one provider has. Matching is exact and
 * case-sensitive; anything else is rejected with the closest runnable models. A selected model with a
 * runnable twin differing only by case is rejected as ambiguous, because Pi matches provider and id
 * case-insensitively and launches the first catalog match. Every list in an error is capped at
 * `MAX_LISTED_MODELS` entries.
 */
export function resolveModel(value: string, catalog: ModelCatalog): ModelResolution {
  const exact = catalog.available.filter((model) => qualifiedName(model) === value);
  if (exact.length === 1) return selected(value, exact[0]!, catalog);
  if (exact.length > 1) {
    const splits = capList(exact.map((model) => `provider "${model.provider}" with id "${model.id}"`));
    return { ok: false, error: `Model "${value}" is ambiguous: it names ${splits}. ${LIST_MODELS_HINT}` };
  }

  const matches = catalog.available.filter((model) => model.id === value);
  const sessionMatch = matches.find((model) => model.provider === catalog.sessionProvider);
  if (sessionMatch) return selected(value, sessionMatch, catalog);
  if (matches.length === 1) return selected(value, matches[0]!, catalog);
  if (matches.length > 1) {
    return { ok: false, error: `Model "${value}" is ambiguous; use one of: ${listModels(value, matches, catalog)}. ${LIST_MODELS_HINT}` };
  }

  const listed = catalog.available.length === 0 ? 'none are runnable' : `runnable models: ${listModels(value, catalog.available, catalog)}`;
  return { ok: false, error: `Unknown model "${value}"; ${listed}. ${LIST_MODELS_HINT}` };
}

function selected(value: string, model: RunnableModel, catalog: ModelCatalog): ModelResolution {
  const provider = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  const twins = catalog.available.filter((other) => other.provider.toLowerCase() === provider && other.id.toLowerCase() === id);
  if (twins.length > 1) {
    const names = capList(twins.map(qualifiedName));
    return {
      ok: false,
      error: `Model "${value}" is ambiguous: Pi matches provider and id case-insensitively, so it cannot tell apart ${names}. ${LIST_MODELS_HINT}`,
    };
  }
  return resolved(model);
}

function resolved(model: RunnableModel): ModelResolution {
  return { ok: true, model: qualifiedName(model), provider: model.provider, id: model.id };
}

function listModels(value: string, models: readonly RunnableModel[], catalog: ModelCatalog): string {
  const ranked = models
    .map((model, index) => ({
      name: qualifiedName(model),
      closeness: Math.max(commonPrefixLength(value, model.id), commonPrefixLength(value, qualifiedName(model))),
      isSession: model.provider === catalog.sessionProvider,
      index,
    }))
    .sort((a, b) => b.closeness - a.closeness || Number(b.isSession) - Number(a.isSession) || a.index - b.index)
    .map((entry) => entry.name);
  return capList(ranked);
}

function capList(entries: readonly string[]): string {
  const shown = entries.slice(0, MAX_LISTED_MODELS).join(', ');
  const hidden = entries.length - MAX_LISTED_MODELS;
  return hidden > 0 ? `${shown}, and ${hidden} more` : shown;
}

function commonPrefixLength(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) length++;
  return length;
}
