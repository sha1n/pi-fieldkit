import type { WebSearchConfig } from './config.ts';
import { isAnthropicOAuthToken } from './credentials.ts';
import { Redactor, TURN_OFF_HINT, WebSearchError } from './errors.ts';
import {
  type ApiError,
  basePath,
  Deadline,
  endpoint,
  type Fetch,
  httpErrorDetail,
  parseBaseUrl,
  readApiError,
  redactResult,
  sseEvents,
  transportFailure,
} from './http.ts';
import { type Citation, INSTRUCTIONS, normalizeRequest, type SearchRequest, type SearchResult } from './request.ts';
import { type ResponsesUsage, responsesTokens } from './usage.ts';

export type { Citation, SearchRequest, SearchResult } from './request.ts';
export { type SseScanStats, sseEvents } from './http.ts';

export interface SearchCredential {
  /** The ChatGPT-plan OAuth access token (or an OpenAI API key). */
  apiKey?: string;
  baseUrl?: string;
}

export interface SearchOptions extends SearchCredential {
  /**
   * Resolves the credential inside the search deadline and cancellation; its result replaces `apiKey` and `baseUrl`.
   * The search stops waiting for it on timeout or abort.
   */
  resolveCredential?: () => Promise<SearchCredential | undefined>;
  config: WebSearchConfig;
  fetch?: Fetch;
  signal?: AbortSignal;
  /** A deadline already running, e.g. across a native credential lookup; it replaces `signal`. */
  deadline?: Deadline;
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

const USAGE_URL = 'https://chatgpt.com/settings/usage';
const TIMEOUT_REMEDY = 'Raise webSearch.timeoutSeconds or lower webSearch.effort.';

/**
 * Builds a Responses API body that satisfies the ChatGPT-plan route: `store: false`, `stream: true`,
 * `instructions` instead of a system message, and none of the fields that route rejects.
 * See https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 */
export function buildRequestBody(req: SearchRequest, config: WebSearchConfig): Record<string, unknown> {
  const { query, allowedDomains: allowed, blockedDomains: blocked } = normalizeRequest(req);
  const tool: Record<string, unknown> = { type: 'web_search', search_context_size: config.contextSize };
  if (allowed.length > 0) tool.filters = { allowed_domains: allowed };
  if (blocked.length > 0) tool.filters = { blocked_domains: blocked };
  return {
    model: config.model,
    instructions: INSTRUCTIONS,
    input: [{ role: 'user', content: query }],
    reasoning: { effort: config.effort },
    tools: [tool],
    include: ['web_search_call.action.sources'],
    store: false,
    stream: true,
  };
}

function httpError(status: number, error: ApiError, redactor: Redactor): WebSearchError {
  const detail = httpErrorDetail(status, error, redactor);
  if (status === 401) {
    return new WebSearchError(
      'auth',
      `OpenAI rejected the credential (${detail}). Run /login and choose OpenAI (Sign in with ChatGPT). If it persists after signing in again, OpenAI may have ended ChatGPT-plan API access. ${TURN_OFF_HINT}`,
    );
  }
  if (status === 400 && (error.code === 'model_not_found' || error.param === 'model')) {
    return new WebSearchError('config', `OpenAI rejected the model (${detail}). Change webSearch.model in settings.json.`);
  }
  if (status === 400 && error.param?.startsWith('reasoning')) {
    return new WebSearchError('config', `OpenAI rejected the reasoning effort (${detail}). Change webSearch.effort in settings.json.`);
  }
  if (status === 400 && error.param?.includes('search_context_size')) {
    return new WebSearchError('config', `OpenAI rejected the context size (${detail}). Change webSearch.contextSize in settings.json.`);
  }
  if (status === 429 && error.code === 'subscription_sharing_usage_limit_exceeded') {
    return new WebSearchError('quota', `The ChatGPT plan usage limit for this app is reached (${detail}). See ${USAGE_URL}.`);
  }
  if (status === 429 || status >= 500) return new WebSearchError('unavailable', `OpenAI is unavailable; retry later (${detail}).`);
  return new WebSearchError('contract', `OpenAI rejected the request (${detail}).`);
}

type StreamError = { code?: unknown; message?: unknown } | undefined;

/** The fields read from an untrusted Responses stream item; each is type-checked before use. */
interface StreamItem {
  type?: unknown;
  action?: { query?: unknown; queries?: unknown; sources?: unknown; url?: unknown } | null;
  content?: unknown;
}

/** The fields read from an untrusted Responses stream `response`; each is type-checked before use. */
interface StreamResponse {
  usage?: ResponsesUsage | null;
  error?: StreamError;
  incomplete_details?: { reason?: unknown } | null;
}

function streamFailure(error: StreamError, redactor: Redactor): WebSearchError {
  const code = typeof error?.code === 'string' ? error.code : 'unknown_error';
  const message = typeof error?.message === 'string' ? error.message : '';
  const detail = redactor.detail(`${code}${message ? `: ${message}` : ''}`);
  if (code === 'subscription_sharing_usage_limit_exceeded') {
    return new WebSearchError('quota', `The ChatGPT plan usage limit for this app is reached (${detail}). See ${USAGE_URL}.`);
  }
  if (code === 'subscription_sharing_usage_unavailable') {
    return new WebSearchError('unavailable', `ChatGPT plan usage could not be checked; retry later (${detail}).`);
  }
  return responsesStreamFailure(error, redactor);
}

/** Maps a Responses stream failure that has no route-specific meaning. */
export function responsesStreamFailure(error: StreamError, redactor: Redactor): WebSearchError {
  const code = typeof error?.code === 'string' ? error.code : 'unknown_error';
  const message = typeof error?.message === 'string' ? error.message : '';
  return new WebSearchError('upstream', `The search failed (${redactor.detail(`${code}${message ? `: ${message}` : ''}`)}).`);
}

function withoutTracking(url: string): string {
  if (!URL.canParse(url)) return url;
  const hashAt = url.indexOf('#');
  const end = hashAt === -1 ? url.length : hashAt;
  const queryAt = url.slice(0, end).indexOf('?');
  if (queryAt === -1) return url;
  // Edits the raw text because re-serializing through URLSearchParams rewrites untouched fields.
  const fields = url.slice(queryAt + 1, end).split('&');
  const kept = fields.filter((field) => {
    // URLSearchParams drops one leading '?' from its init; the prefix keeps a literal '?' in the key.
    const pairs = [...new URLSearchParams(`?${field}`)];
    return !(pairs.length === 1 && pairs[0][0] === 'utm_source' && pairs[0][1] === 'openai');
  });
  if (kept.length === fields.length) return url;
  const query = kept.some(Boolean) ? `?${kept.join('&')}` : '';
  return url.slice(0, queryAt) + query + url.slice(end);
}

export interface ResponsesStreamOptions {
  /** Maps `response.failed` and `error` events; defaults to the OpenAI route's mapping. */
  failure?: (error: StreamError, redactor: Redactor) => WebSearchError;
  /** Report the model `response.completed` (else `response.created`) names instead of the requested one. */
  reportStreamModel?: boolean;
}

/** Parses a Responses API stream into a result answered by `model`; remote text in an error passes through `redactor`. */
export async function readResponsesStream(
  events: AsyncIterable<Record<string, unknown>>,
  model: string,
  redactor: Redactor,
  { failure = streamFailure, reportStreamModel = false }: ResponsesStreamOptions = {},
): Promise<SearchResult> {
  let createdModel: string | undefined;
  let completedModel: string | undefined;
  const texts: string[] = [];
  const citations = new Map<string, Citation>();
  const sources = new Set<string>();
  const queries: string[] = [];
  let sawMessage = false;
  let refusal: string | undefined;
  let usage: SearchResult['usage'];
  let tokens: SearchResult['tokens'];
  let finished = false;

  for await (const event of events) {
    switch (event.type) {
      case 'response.output_item.done': {
        const item = event.item as StreamItem | undefined;
        if (item?.type === 'web_search_call') {
          const action = item.action ?? {};
          if (typeof action.query === 'string') queries.push(action.query);
          if (Array.isArray(action.queries)) queries.push(...action.queries.filter((q: unknown) => typeof q === 'string'));
          for (const source of Array.isArray(action.sources) ? action.sources : []) {
            if (typeof source?.url === 'string') sources.add(withoutTracking(source.url));
          }
          if (typeof action.url === 'string') sources.add(withoutTracking(action.url));
        } else if (item?.type === 'message') {
          sawMessage = true;
          for (const part of Array.isArray(item.content) ? item.content : []) {
            if (part?.type === 'output_text' && typeof part.text === 'string') {
              texts.push(part.text);
              for (const a of Array.isArray(part.annotations) ? part.annotations : []) {
                if (a?.type !== 'url_citation' || typeof a.url !== 'string') continue;
                const url = withoutTracking(a.url);
                if (!citations.has(url)) citations.set(url, { title: typeof a.title === 'string' ? a.title : url, url });
              }
            } else if (part?.type === 'refusal' && typeof part.refusal === 'string') {
              refusal = part.refusal;
            }
          }
        }
        break;
      }
      case 'response.created':
        createdModel = modelOf(event.response);
        break;
      case 'response.completed': {
        completedModel = modelOf(event.response);
        const u = (event.response as StreamResponse | undefined)?.usage;
        if (typeof u?.input_tokens === 'number' && typeof u?.output_tokens === 'number') {
          usage = { input: u.input_tokens, output: u.output_tokens };
          tokens = responsesTokens(u);
        }
        finished = true;
        break;
      }
      case 'response.failed':
        throw failure((event.response as StreamResponse | undefined)?.error, redactor);
      case 'response.incomplete': {
        const reason = (event.response as StreamResponse | undefined)?.incomplete_details?.reason;
        const detail = redactor.detail(typeof reason === 'string' ? reason : 'unknown reason');
        throw new WebSearchError('upstream', `The search ended incomplete (${detail}).`);
      }
      case 'error':
        throw failure(event as { code?: unknown; message?: unknown }, redactor);
    }
    // Upstream may hold the stream open after the terminal event; leaving the loop releases the body.
    if (finished) break;
  }

  if (!finished) throw new WebSearchError('contract', 'The response stream ended without a response.completed event.');
  if (texts.length === 0) {
    if (refusal) throw new WebSearchError('upstream', `The model refused: ${redactor.detail(refusal)}`);
    throw new WebSearchError(
      'contract',
      sawMessage ? 'The answer message has no output_text content.' : 'The response completed without an answer message.',
    );
  }
  const cited = [...citations.keys()];
  return {
    answer: texts.join('\n\n'),
    citations: [...citations.values()],
    sources: [...new Set([...sources, ...cited.filter((url) => !sources.has(url))])],
    queries,
    model: (reportStreamModel && (completedModel ?? createdModel)) || model,
    usage,
    tokens,
  };
}

function modelOf(response: unknown): string | undefined {
  const model = (response as { model?: unknown } | undefined)?.model;
  return typeof model === 'string' && model ? model : undefined;
}

/**
 * Runs one search through the OpenAI Responses API hosted `web_search` tool.
 * Every failure is a {@link WebSearchError}; its `kind` says who must act.
 */
export async function webSearch(req: SearchRequest, options: SearchOptions): Promise<SearchResult> {
  const { config } = options;
  const body = buildRequestBody(req, config);
  const deadline = options.deadline ?? new Deadline(config.timeoutSeconds, options.signal);
  const signal = deadline.signal;
  const stopped = () => deadline.stopped(TIMEOUT_REMEDY);

  // Credential failures propagate unclassified, as they did when callers resolved the credential themselves.
  const credential = options.resolveCredential ? await deadline.until(options.resolveCredential, TIMEOUT_REMEDY) : options;
  if (!credential?.apiKey) {
    throw new WebSearchError('auth', 'No OpenAI credential. Run /login and choose OpenAI (Sign in with ChatGPT).');
  }
  if (isAnthropicOAuthToken(credential.apiKey)) {
    throw new WebSearchError(
      'config',
      'The OpenAI credential looks like an Anthropic OAuth token and is not sent to OpenAI. Fix the OpenAI credential: run /login and choose OpenAI, or set OPENAI_API_KEY.',
    );
  }

  const base = parseBaseUrl('OpenAI', credential.baseUrl) ?? new URL(DEFAULT_BASE_URL);
  const url = endpoint(base, `${basePath(base)}/responses`);
  const apiKey = credential.apiKey;
  const redactor = new Redactor(apiKey);
  const doFetch = options.fetch ?? fetch;

  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      // The bearer token must never reach another origin.
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw httpError(response.status, await readApiError(response, signal), redactor);
    if (!response.body) throw new WebSearchError('contract', 'The response has no body.');
    const events = sseEvents(response.body, undefined, signal);
    return redactResult(await readResponsesStream(events, config.model, redactor), redactor);
  } catch (error) {
    // A caller may abort with any reason, including a WebSearchError; the stopped state decides the outcome.
    const cancelled = stopped();
    if (cancelled) throw cancelled;
    if (error instanceof WebSearchError) throw error;
    throw new WebSearchError('unavailable', transportFailure('OpenAI', error, apiKey));
  }
}
