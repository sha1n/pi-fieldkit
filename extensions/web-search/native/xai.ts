import { type ApiError, basePath, endpoint, type NativeSearch, postNative } from '../http.ts';
import { INSTRUCTIONS } from '../request.ts';
import { readResponsesStream, responsesStreamFailure } from '../search.ts';

const DEFAULT_BASE_URL = 'https://api.x.ai/v1';

/** xAI answers an invalid key with HTTP 400 and no structured code for it, so its error text is the only signal. */
function keyRejected(status: number, error: ApiError): boolean {
  return status === 400 && /incorrect api key/i.test(error.message ?? '');
}

/** Searches through the xAI Responses API hosted `web_search` tool with the session model. */
export const xaiSearch: NativeSearch = (req, options) => {
  const tool: Record<string, unknown> = { type: 'web_search' };
  if (req.allowedDomains.length > 0) tool.filters = { allowed_domains: req.allowedDomains };
  if (req.blockedDomains.length > 0) tool.filters = { excluded_domains: req.blockedDomains };
  const base = options.baseUrl ?? new URL(DEFAULT_BASE_URL);
  return postNative({
    provider: 'xAI',
    url: endpoint(base, `${basePath(base)}/responses`),
    headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: {
      model: options.modelId,
      input: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: req.query },
      ],
      tools: [tool],
      stream: true,
      store: false,
    },
    fetch: options.fetch,
    deadline: options.deadline,
    keyRejected,
    credential: options.apiKey,
    parse: (events, redactor) =>
      readResponsesStream(events, options.modelId, redactor, {
        failure: responsesStreamFailure,
        reportStreamModel: true,
      }),
  });
};
