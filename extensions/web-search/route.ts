import type { WebSearchConfig } from './config.ts';
import { isAnthropicOAuthToken } from './credentials.ts';
import { TURN_OFF_HINT, WebSearchError } from './errors.ts';
import { Deadline, type NativeSearch, parseBaseUrl } from './http.ts';
import { anthropicSearch } from './native/anthropic.ts';
import { googleSearch } from './native/google.ts';
import { xaiSearch } from './native/xai.ts';
import { type NormalizedRequest, normalizeRequest, type SearchRequest, type SearchResult } from './request.ts';
import { type SearchCredential, webSearch } from './search.ts';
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
    find?(provider: string, modelId: string): { baseUrl?: string; cost?: Rates } | undefined;
    /** Pi's provider definition; the OpenAI route refuses to send a credential when it is missing or points elsewhere. */
    getProvider(provider: string): { baseUrl?: string; auth: { oauth?: { loginLabel?: string } } } | undefined;
  };
}

/** A search's result and the prices of the model that ran it, if known. */
export interface RoutedResult {
  result: SearchResult;
  rates?: Rates;
}

/** A native route holds the session model as it was before the credential lookup, so the search never re-reads it. */
export type Route = { name: 'openai' } | { name: NativeRoute; modelId: string; apiKey: string; baseUrl?: string; rates?: Rates };

const NATIVE: Record<NativeRoute, NativeSearch> = {
  anthropic: anthropicSearch('anthropic'),
  deepseek: anthropicSearch('deepseek'),
  google: googleSearch,
  xai: xaiSearch,
};

/** xAI rejects more than five domains in one web_search filter. */
const XAI_MAX_DOMAINS = 5;

const ANTHROPIC_OAUTH_SOURCES = new Set(['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN']);

const OPENAI = 'openai';

/**
 * The sources Pi 1.8.0 reports for an API key; the OpenAI route sends any other credential only when the `openai`
 * provider's OAuth is the built-in ChatGPT login, so an unknown or renamed source fails closed.
 */
const OPENAI_API_KEY_SOURCES = new Set(['OPENAI_API_KEY', 'stored credential', 'configured API key']);

/** The login label of Pi's built-in ChatGPT OAuth; Pi exposes no issuer to extensions, so the label identifies it. */
const CHATGPT_LOGIN_LABEL = 'Sign in with ChatGPT';

const UNIDENTIFIED_CREDENTIAL =
  'The OpenAI credential is neither an OpenAI API key nor the ChatGPT login, so it is not sent to OpenAI. Run /login and choose OpenAI (Sign in with ChatGPT), or set OPENAI_API_KEY.';

/** The only endpoint the OpenAI route sends to; search.ts sends to the same constant. */
const OPENAI_BASE_URL = 'https://api.openai.com/v1';

const OPENAI_ENDPOINT_ONLY =
  "pi's `openai` provider or WebSearch's model does not point at https://api.openai.com/v1, so the OpenAI credential is not sent. WebSearch's OpenAI route supports only OpenAI's own endpoint: remove the baseUrl override of the `openai` provider and its models.";

const LOOKUP_FAILED =
  'The credential lookup failed; its error is not shown, as it may quote the credential. Run /login, or check the provider configuration.';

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
  // `ctx.model` is a live getter: the session may switch models while the lookup is pending.
  const live = ctx.model;
  const model = live && { ...live };
  const name = candidate(model, config, req);
  if (!name || !model) return { name: 'openai' };
  const result = await lookup(model.provider);
  const apiKey = apiKeyFor(name, result);
  if (!apiKey) return { name: 'openai' };
  return { name, modelId: model.id, apiKey, baseUrl: result?.auth.baseUrl ?? model.baseUrl, rates: model.cost };
}

/**
 * Looks up `provider`'s credential. A failure becomes a fixed `auth` error, as the resolver's error may quote the
 * credential; it runs inside the deadline, so the deadline's own timeout and cancellation keep their kinds.
 */
async function lookupCredential(ctx: RouteContext, provider: string): Promise<ProviderAuth | undefined> {
  try {
    return await ctx.modelRegistry.getProviderAuth(provider);
  } catch {
    throw new WebSearchError('auth', LOOKUP_FAILED);
  }
}

/**
 * The OpenAI credential as it is sent: trimmed, so the header and every redactor hold the same text, and only when it
 * is an API key or the ChatGPT login, and only while every base URL it could go to is OpenAI's own.
 */
async function openAiCredential(ctx: RouteContext, model: string, onCredential: (credential: string) => void): Promise<SearchCredential> {
  // Fails closed on a registry without getProvider (older Pi), as the provider's base URL cannot be checked.
  const provider = ctx.modelRegistry.getProvider?.(OPENAI);
  const catalogModel = ctx.modelRegistry.find?.(OPENAI, model);
  // Checked before the lookup, so a refused configuration never resolves the credential (e.g. runs a `!command`).
  if (!isOpenAiBaseUrl(provider?.baseUrl) || (catalogModel && !isOpenAiBaseUrl(catalogModel.baseUrl))) {
    throw new WebSearchError('config', OPENAI_ENDPOINT_ONLY, TURN_OFF_HINT);
  }
  const chatGptLogin = provider?.auth.oauth?.loginLabel === CHATGPT_LOGIN_LABEL;
  const result = await lookupCredential(ctx, OPENAI);
  if (result?.auth.baseUrl !== undefined && !isOpenAiBaseUrl(result.auth.baseUrl)) {
    throw new WebSearchError('config', OPENAI_ENDPOINT_ONLY, TURN_OFF_HINT);
  }
  const apiKey = result?.auth.apiKey?.trim();
  if (apiKey && !chatGptLogin && !OPENAI_API_KEY_SOURCES.has(result?.source ?? '')) {
    throw new WebSearchError('auth', UNIDENTIFIED_CREDENTIAL);
  }
  onCredential(apiKey ?? '');
  return { apiKey };
}

/** Plain string equality after trailing slashes: no URL parsing or case folding, so no spelling variant passes. */
function isOpenAiBaseUrl(value: string | undefined): boolean {
  return value !== undefined && value.replace(/\/+$/, '') === OPENAI_BASE_URL;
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
  const route = await selectRoute(ctx, config, normalized, (provider) => deadline.until(() => lookupCredential(ctx, provider)));
  if (route.name === 'openai') {
    const result = await webSearch(req, { config, deadline, resolveCredential: () => openAiCredential(ctx, config.model, onCredential) });
    return { result, rates: ctx.modelRegistry.find?.(OPENAI, config.model)?.cost };
  }
  const { name, modelId, apiKey, baseUrl, rates } = route;
  onCredential(apiKey);
  const result = await NATIVE[name](normalized, { modelId, apiKey, baseUrl: parseBaseUrl(name, baseUrl), fetch, deadline });
  return { result, rates };
}
