import { type Redactor, WebSearchError } from '../errors.ts';
import { arrayField, basePath, endpoint, isRecord, type NativeSearch, postNative, recordField } from '../http.ts';
import { type Citation, INSTRUCTIONS, type SearchResult } from '../request.ts';
import { count } from '../usage.ts';

const ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

function messagesUrl(flavor: 'anthropic' | 'deepseek', baseUrl: URL | undefined): string {
  const base = baseUrl ?? new URL(flavor === 'deepseek' ? DEEPSEEK_BASE_URL : ANTHROPIC_BASE_URL);
  const path = basePath(base);
  if (flavor === 'deepseek') return endpoint(base, `${path.replace(/\/v1$/, '')}/anthropic/v1/messages`);
  return endpoint(base, path.endsWith('/v1') ? `${path}/messages` : `${path}/v1/messages`);
}

/**
 * Searches through the Anthropic Messages API `web_search` server tool with the session model; `deepseek` selects
 * DeepSeek's Anthropic-compatible endpoint.
 */
export function anthropicSearch(flavor: 'anthropic' | 'deepseek'): NativeSearch {
  return (req, options) => {
    const tool: Record<string, unknown> = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
    if (req.allowedDomains.length > 0) tool.allowed_domains = req.allowedDomains;
    if (req.blockedDomains.length > 0) tool.blocked_domains = req.blockedDomains;
    return postNative({
      provider: flavor === 'anthropic' ? 'Anthropic' : 'DeepSeek',
      url: messagesUrl(flavor, options.baseUrl),
      headers: {
        'x-api-key': options.apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: {
        model: options.modelId,
        max_tokens: 4096,
        stream: true,
        system: INSTRUCTIONS,
        messages: [{ role: 'user', content: req.query }],
        tools: [tool],
      },
      fetch: options.fetch,
      deadline: options.deadline,
      credential: options.apiKey,
      parse: (events, redactor) => readMessagesStream(events, options.modelId, redactor),
    });
  };
}

function streamFailure(error: { type?: unknown; message?: unknown } | undefined, redactor: Redactor): WebSearchError {
  const type = typeof error?.type === 'string' ? error.type : 'unknown_error';
  const message = typeof error?.message === 'string' ? error.message : '';
  const detail = redactor.detail(`${type}${message ? `: ${message}` : ''}`);
  if (type === 'overloaded_error' || type === 'api_error') {
    return new WebSearchError('unavailable', `The search failed; retry later (${detail}).`);
  }
  if (type === 'rate_limit_error') return new WebSearchError('quota', `The rate limit or quota is reached (${detail}).`);
  return new WebSearchError('upstream', `The search failed (${detail}).`);
}

function queryOf(input: unknown): string | undefined {
  const query = (input as { query?: unknown } | undefined)?.query;
  return typeof query === 'string' && query ? query : undefined;
}

/** Whether a message usage reports any token counter pi accounts for. */
function hasCounter(usage: Record<string, unknown> | undefined): boolean {
  return (
    typeof usage?.input_tokens === 'number' ||
    typeof usage?.output_tokens === 'number' ||
    typeof usage?.cache_read_input_tokens === 'number' ||
    typeof usage?.cache_creation_input_tokens === 'number' ||
    typeof longCacheWrite(usage) === 'number'
  );
}

/** The one-hour cache-write counter of a message usage, when it reports one. */
function longCacheWrite(usage: Record<string, unknown> | undefined): unknown {
  const creation = usage?.cache_creation;
  return isRecord(creation) ? creation.ephemeral_1h_input_tokens : undefined;
}

/** Parses an Anthropic Messages stream into a result; `fallbackModel` answers when `message_start` names none. */
async function readMessagesStream(
  events: AsyncIterable<Record<string, unknown>>,
  fallbackModel: string,
  redactor: Redactor,
): Promise<SearchResult> {
  let model = fallbackModel;
  let answer = '';
  const citations = new Map<string, Citation>();
  const sources = new Set<string>();
  const queries: string[] = [];
  const toolInputs = new Map<number, string>();
  let searchError: string | undefined;
  let input: number | undefined;
  let output: number | undefined;
  // pi prices the final non-null input and cache counters; `details.usage` keeps message_start's input.
  let finalInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cacheWrite1h = 0;
  let counted = false;
  let finished = false;

  for await (const e of events) {
    const index = typeof e.index === 'number' ? e.index : undefined;
    switch (e.type) {
      case 'message_start': {
        const message = recordField(e.message, 'a message_start message');
        if (typeof message.model === 'string' && message.model) model = message.model;
        const usage = recordField(message.usage, 'message usage', true);
        counted ||= hasCounter(usage);
        if (typeof usage?.input_tokens === 'number') input = usage.input_tokens;
        if (typeof usage?.output_tokens === 'number') output = usage.output_tokens;
        finalInput = count(usage?.input_tokens);
        cacheRead = count(usage?.cache_read_input_tokens);
        cacheWrite = count(usage?.cache_creation_input_tokens);
        cacheWrite1h = count(longCacheWrite(usage));
        break;
      }
      case 'content_block_start': {
        const block = recordField(e.content_block, 'a content_block');
        if (block.type === 'server_tool_use') {
          const query = queryOf(block.input);
          if (query) queries.push(query);
          else if (index !== undefined) toolInputs.set(index, '');
        } else if (block.type === 'web_search_tool_result') {
          if (isRecord(block.content)) {
            if (block.content.type === 'web_search_tool_result_error') {
              searchError = typeof block.content.error_code === 'string' ? block.content.error_code : 'unknown_error';
            }
          } else {
            for (const item of arrayField(block.content, 'web_search_tool_result content')) {
              if (isRecord(item) && typeof item.url === 'string') sources.add(item.url);
            }
          }
        } else if (block.type === 'text' && typeof block.text === 'string') {
          answer += block.text;
        }
        break;
      }
      case 'content_block_delta': {
        const delta = recordField(e.delta, 'a content_block_delta delta');
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          answer += delta.text;
        } else if (delta.type === 'citations_delta') {
          const citation = recordField(delta.citation, 'a citation');
          const { url, title } = citation;
          if (typeof url === 'string' && !citations.has(url)) {
            citations.set(url, { title: typeof title === 'string' && title ? title : url, url });
          }
        } else if (delta.type === 'input_json_delta' && index !== undefined && typeof delta.partial_json === 'string') {
          const json = toolInputs.get(index);
          if (json !== undefined) toolInputs.set(index, json + delta.partial_json);
        }
        break;
      }
      case 'content_block_stop': {
        if (index === undefined) break;
        const json = toolInputs.get(index);
        if (json === undefined) break;
        toolInputs.delete(index);
        let parsed: unknown;
        try {
          parsed = json ? JSON.parse(json) : {};
        } catch {
          throw new WebSearchError('contract', 'The web_search tool input is malformed.');
        }
        const query = queryOf(parsed);
        if (query) queries.push(query);
        break;
      }
      case 'message_delta': {
        const usage = recordField(e.usage, 'message_delta usage', true);
        counted ||= hasCounter(usage);
        if (typeof usage?.output_tokens === 'number') output = usage.output_tokens;
        if (usage?.input_tokens != null) finalInput = count(usage.input_tokens);
        if (usage?.cache_read_input_tokens != null) cacheRead = count(usage.cache_read_input_tokens);
        if (usage?.cache_creation_input_tokens != null) cacheWrite = count(usage.cache_creation_input_tokens);
        if (longCacheWrite(usage) != null) cacheWrite1h = count(longCacheWrite(usage));
        const stopReason = recordField(e.delta, 'message_delta delta', true)?.stop_reason;
        if (stopReason === 'max_tokens' || stopReason === 'pause_turn') {
          throw new WebSearchError('upstream', `The answer is incomplete (stop_reason ${stopReason}).`);
        }
        break;
      }
      case 'message_stop':
        finished = true;
        break;
      case 'error':
        throw streamFailure(recordField(e.error, 'an error', true), redactor);
    }
    // Upstream may hold the stream open after the terminal event; leaving the loop releases the body.
    if (finished) break;
  }

  if (!finished) throw new WebSearchError('contract', 'The response stream ended without a message_stop event.');
  if (!answer.trim()) {
    if (searchError) throw new WebSearchError('upstream', `The web search failed (${redactor.detail(searchError)}).`);
    throw new WebSearchError('contract', 'The response completed without answer text.');
  }
  return {
    answer,
    citations: [...citations.values()],
    sources: [...new Set([...sources, ...citations.keys()])],
    queries,
    model,
    usage: input !== undefined && output !== undefined ? { input, output } : undefined,
    tokens: counted
      ? {
          input: finalInput,
          output: count(output),
          cacheRead,
          cacheWrite,
          cacheWrite1h: Math.min(cacheWrite1h, cacheWrite),
        }
      : undefined,
  };
}
