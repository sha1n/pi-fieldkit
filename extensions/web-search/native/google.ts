import { type Redactor, WebSearchError } from '../errors.ts';
import { type ApiError, arrayField, basePath, endpoint, isRecord, type NativeSearch, postNative, recordField } from '../http.ts';
import { type Citation, INSTRUCTIONS, type SearchResult } from '../request.ts';
import { add, count, reported } from '../usage.ts';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

interface StreamErrorBody {
  code?: unknown;
  message?: unknown;
  status?: unknown;
}

function streamError(error: StreamErrorBody, redactor: Redactor): WebSearchError {
  const status = typeof error.status === 'string' ? error.status : String(error.code ?? 'error');
  const message = typeof error.message === 'string' ? `: ${error.message}` : '';
  const code = typeof error.code === 'number' ? error.code : 0;
  const kind = code === 429 ? 'quota' : code >= 500 || status === 'UNAVAILABLE' ? 'unavailable' : 'upstream';
  return new WebSearchError(kind, `The search failed (${redactor.detail(`${status}${message}`)}).`);
}

async function readGeminiStream(
  events: AsyncIterable<Record<string, unknown>>,
  modelId: string,
  redactor: Redactor,
): Promise<SearchResult> {
  const texts: string[] = [];
  const queries = new Set<string>();
  const citations = new Map<string, Citation>();
  let model = modelId;
  let usage: SearchResult['usage'];
  let tokens: SearchResult['tokens'];
  let finishReason: string | undefined;

  for await (const chunk of events) {
    if (chunk.error !== undefined) throw streamError(recordField(chunk.error, 'an error'), redactor);
    if (typeof chunk.modelVersion === 'string' && chunk.modelVersion) model = chunk.modelVersion;
    const usageMetadata = recordField(chunk.usageMetadata, 'usageMetadata', true);
    if (usageMetadata) {
      usage = {
        input: typeof usageMetadata.promptTokenCount === 'number' ? usageMetadata.promptTokenCount : 0,
        output: typeof usageMetadata.candidatesTokenCount === 'number' ? usageMetadata.candidatesTokenCount : 0,
      };
      // As pi counts Gemini: cached prompt tokens are cache reads, thinking tokens are output.
      const cacheRead = count(usageMetadata.cachedContentTokenCount);
      const input = Math.max(0, count(usageMetadata.promptTokenCount) - cacheRead);
      const reasoning = count(usageMetadata.thoughtsTokenCount);
      const output = add(count(usageMetadata.candidatesTokenCount), reasoning);
      tokens = {
        input,
        output,
        cacheRead,
        cacheWrite: 0,
        reasoning,
        totalTokens: reported(usageMetadata.totalTokenCount, add(input, output, cacheRead)),
      };
    }
    const candidates = arrayField(chunk.candidates, 'candidates');
    if (candidates.length === 0) continue;
    const candidate = recordField(candidates[0], 'a candidate');
    if (typeof candidate.finishReason === 'string') finishReason = candidate.finishReason;
    const content = recordField(candidate.content, 'candidate content', true);
    for (const item of arrayField(content?.parts, 'content parts')) {
      const part = recordField(item, 'a content part');
      if (part.thought === true || typeof part.text !== 'string') continue;
      texts.push(part.text);
    }
    const grounding = recordField(candidate.groundingMetadata, 'groundingMetadata', true);
    for (const query of arrayField(grounding?.webSearchQueries, 'webSearchQueries')) {
      if (typeof query === 'string' && query) queries.add(query);
    }
    for (const item of arrayField(grounding?.groundingChunks, 'groundingChunks')) {
      const web = recordField(recordField(item, 'a grounding chunk').web, 'a grounding chunk web source', true);
      const uri = web?.uri;
      if (typeof uri !== 'string' || !uri || citations.has(uri)) continue;
      const title = web?.title;
      citations.set(uri, { title: typeof title === 'string' && title ? title : uri, url: uri });
    }
  }

  const answer = texts.join('');
  if (!answer) {
    if (finishReason && finishReason !== 'STOP') {
      throw new WebSearchError('upstream', `The search ended without an answer (${redactor.detail(finishReason)}).`);
    }
    throw new WebSearchError('contract', 'The response stream ended without answer text.');
  }
  if (!finishReason) throw new WebSearchError('contract', 'The response stream ended without a finishReason.');
  if (finishReason === 'MAX_TOKENS') {
    throw new WebSearchError('upstream', `The answer is incomplete (finishReason ${finishReason}).`);
  }
  return {
    answer,
    citations: [...citations.values()],
    sources: [...citations.keys()],
    queries: [...queries],
    model,
    usage,
    tokens,
  };
}

/** Gemini answers an invalid key with HTTP 400 and an `API_KEY_INVALID` ErrorInfo detail. */
function keyRejected(status: number, error: ApiError): boolean {
  if (status !== 400 || !isRecord(error.body) || !isRecord(error.body.error)) return false;
  const details = error.body.error.details;
  return (
    Array.isArray(details) &&
    details.some(
      (detail) => isRecord(detail) && detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && detail.reason === 'API_KEY_INVALID',
    )
  );
}

/** Searches through the Gemini API `google_search` grounding tool with the session model. */
export const googleSearch: NativeSearch = (req, options) => {
  const base = options.baseUrl ?? new URL(DEFAULT_BASE_URL);
  return postNative({
    provider: 'Google Gemini',
    url: endpoint(base, `${basePath(base)}/models/${encodeURIComponent(options.modelId)}:streamGenerateContent`, 'alt=sse'),
    headers: { 'x-goog-api-key': options.apiKey, 'content-type': 'application/json' },
    body: {
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [{ text: req.query }] }],
      tools: [{ google_search: {} }],
    },
    fetch: options.fetch,
    deadline: options.deadline,
    keyRejected,
    credential: options.apiKey,
    parse: (events, redactor) => readGeminiStream(events, options.modelId, redactor),
  });
};
