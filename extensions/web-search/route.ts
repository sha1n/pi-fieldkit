import type { WebSearchConfig } from './config.ts';
import { isAnthropicOAuthToken } from './credentials.ts';
import { checkBaseUrl, Deadline, type NativeSearch } from './http.ts';
import { anthropicSearch } from './native/anthropic.ts';
import { googleSearch } from './native/google.ts';
import { xaiSearch } from './native/xai.ts';
import { type NormalizedRequest, normalizeRequest, type SearchRequest, type SearchResult } from './request.ts';
import { webSearch } from './search.ts';
import type { Rates } from './usage.ts';

export type NativeRoute = 'anthropic' | 'deepseek' | 'google' | 'xai';
export type RouteName = 'openai' | NativeRoute;

export interface SessionModel {
  provider: string;
  api: string;
  id: string;
  baseUrl?: string;
  cost?: Rates;
}

export interface ProviderAuth {
  auth: { apiKey?: string; baseUrl?: string };
  source?: string;
}

/** The parts of pi's extension context a search needs. */
export interface RouteContext {
  model?: SessionModel;
  modelRegistry: {
    getProviderAuth(provider: string): Promise<ProviderAuth | undefined>;
    find?(provider: string, modelId: string): { cost?: Rates } | undefined;
  };
}

/** A search's result and the prices of the model that ran it, if known. */
export interface RoutedResult {
  result: SearchResult;
  rates?: Rates;
}

export type Route = { name: 'openai' } | { name: NativeRoute; modelId: string; apiKey: string; baseUrl?: string };

const NATIVE: Record<NativeRoute, NativeSearch> = {
  anthropic: anthropicSearch('anthropic'),
  deepseek: anthropicSearch('deepseek'),
  google: googleSearch,
  xai: xaiSearch,
};

/** xAI rejects more than five domains in one web_search filter. */
const XAI_MAX_DOMAINS = 5;

const ANTHROPIC_OAUTH_SOURCES = new Set(['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']);

/** The native route the session model and request allow before credentials are known, if any. */
function candidate(model: SessionModel | undefined, config: WebSearchConfig, req: NormalizedRequest): NativeRoute | undefined {
  if (config.provider !== 'auto' || !model) return undefined;
  const filters = Math.max(req.allowedDomains.length, req.blockedDomains.length);
  if (model.provider === 'anthropic' && model.api === 'anthropic-messages') return 'anthropic';
  if (model.provider === 'deepseek') return filters === 0 ? 'deepseek' : undefined;
  if (model.provider === 'google' && model.api === 'google-generative-ai') return filters === 0 ? 'google' : undefined;
  if (model.provider === 'xai' && model.api === 'openai-responses') return filters <= XAI_MAX_DOMAINS ? 'xai' : undefined;
  return undefined;
}

/** The API key a native route may use; OAuth and subscription tokens never qualify. */
function apiKeyFor(route: NativeRoute, result: ProviderAuth | undefined): string | undefined {
  if (!result) return undefined;
  const apiKey = result.auth.apiKey?.trim();
  // An Anthropic OAuth token never qualifies, whichever provider it is configured for.
  if (!apiKey || result.source === 'OAuth' || isAnthropicOAuthToken(apiKey)) return undefined;
  if (route === 'anthropic' && ANTHROPIC_OAUTH_SOURCES.has(result.source ?? '')) return undefined;
  return apiKey;
}

/**
 * Chooses the route a search takes. `lookup` resolves the session provider's credential; a native route needs an
 * API key from it, otherwise the search uses the OpenAI route.
 */
export async function selectRoute(
  ctx: RouteContext,
  config: WebSearchConfig,
  req: NormalizedRequest,
  lookup: (provider: string) => Promise<ProviderAuth | undefined> = (provider) => ctx.modelRegistry.getProviderAuth(provider),
): Promise<Route> {
  const name = candidate(ctx.model, config, req);
  if (!name || !ctx.model) return { name: 'openai' };
  const result = await lookup(ctx.model.provider);
  const apiKey = apiKeyFor(name, result);
  if (!apiKey) return { name: 'openai' };
  // A supplied baseUrl that is empty once trimmed stays empty, so checkBaseUrl rejects it instead of using the default.
  const baseUrl = (result?.auth.baseUrl ?? ctx.model.baseUrl)?.replace(/\/+$/, '');
  return { name, modelId: ctx.model.id, apiKey, baseUrl };
}

/**
 * Runs one search on the route {@link selectRoute} picks. The deadline covers the credential lookups; a native
 * route failure is final and never retried on the OpenAI route. `onCredential` receives the credential the search
 * uses before it is sent, so the caller can redact it from everything it emits.
 */
export async function routedSearch(
  req: SearchRequest,
  ctx: RouteContext,
  config: WebSearchConfig,
  signal?: AbortSignal,
  onCredential: (credential: string) => void = () => undefined,
): Promise<RoutedResult> {
  const normalized = normalizeRequest(req);
  const deadline = new Deadline(config.timeoutSeconds, signal);
  const route = await selectRoute(ctx, config, normalized, (provider) => deadline.until(() => ctx.modelRegistry.getProviderAuth(provider)));
  if (route.name === 'openai') {
    const result = await webSearch(req, {
      config,
      deadline,
      resolveCredential: async () => {
        const auth = (await ctx.modelRegistry.getProviderAuth('openai'))?.auth;
        onCredential(auth?.apiKey ?? '');
        return auth;
      },
    });
    return { result, rates: ctx.modelRegistry.find?.('openai', config.model)?.cost };
  }
  const { name, ...credential } = route;
  onCredential(credential.apiKey);
  checkBaseUrl(name, credential.baseUrl);
  const result = await NATIVE[name](normalized, { ...credential, fetch, deadline });
  return { result, rates: ctx.model?.cost };
}
