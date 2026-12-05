import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_CONFIG, readConfig, type WebSearchConfig } from '../extensions/web-search/config.ts';
import { WebSearchError } from '../extensions/web-search/errors.ts';
import { formatResult } from '../extensions/web-search/format.ts';
import * as search from '../extensions/web-search/search.ts';
import { buildRequestBody, webSearch, type SearchResult } from '../extensions/web-search/search.ts';
import { keepEventLoopAlive } from './helpers/keep-alive.ts';

keepEventLoopAlive();

const config: WebSearchConfig = { ...DEFAULT_CONFIG, model: 'm1', effort: 'low', contextSize: 'medium' };

function sseBody(events: unknown[]): string {
  return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function streamResponse(text: string, init: ResponseInit = { status: 200 }): Response {
  const bytes = new TextEncoder().encode(text);
  // Split mid-event so the parser must buffer across chunks.
  const cut = Math.floor(bytes.length / 2);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, cut));
      controller.enqueue(bytes.slice(cut));
      controller.close();
    },
  });
  return new Response(body, init);
}

const searchCall = {
  type: 'response.output_item.done',
  item: {
    type: 'web_search_call',
    status: 'completed',
    action: {
      type: 'search',
      query: 'node latest',
      sources: [
        { type: 'url', url: 'https://nodejs.org/a' },
        { type: 'url', url: 'https://nodejs.org/b' },
      ],
    },
  },
};
const openPage = {
  type: 'response.output_item.done',
  item: { type: 'web_search_call', status: 'completed', action: { type: 'open_page', url: 'https://nodejs.org/c' } },
};
const message = {
  type: 'response.output_item.done',
  item: {
    type: 'message',
    role: 'assistant',
    content: [
      {
        type: 'output_text',
        text: 'Node 26.13.1 is the latest. ([nodejs.org](https://nodejs.org/a))',
        annotations: [{ type: 'url_citation', url: 'https://nodejs.org/a', title: 'Node.js Releases', start_index: 0, end_index: 10 }],
      },
    ],
  },
};
const completed = {
  type: 'response.completed',
  response: { status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20 } },
};

type FetchCall = { url: string; init: RequestInit };

function fakeFetch(response: Response | (() => Response | Promise<Response>), calls: FetchCall[] = []) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return typeof response === 'function' ? response() : response;
  };
}

async function failure(promise: Promise<unknown>): Promise<WebSearchError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof WebSearchError, `expected WebSearchError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the search to fail');
}

const ok = () => streamResponse(sseBody([{ type: 'response.created', response: {} }, searchCall, openPage, message, completed]));

describe('readConfig', () => {
  it('uses the defaults when webSearch is absent', () => {
    assert.deepEqual(readConfig({}), DEFAULT_CONFIG);
    assert.deepEqual(readConfig(undefined), DEFAULT_CONFIG);
  });

  it('defaults to enabled, a fast model, low effort and medium context', () => {
    assert.equal(DEFAULT_CONFIG.enabled, true);
    assert.equal(DEFAULT_CONFIG.effort, 'low');
    assert.equal(DEFAULT_CONFIG.contextSize, 'medium');
    assert.ok(DEFAULT_CONFIG.model.length > 0);
    assert.ok(DEFAULT_CONFIG.timeoutSeconds > 0);
  });

  it('overrides only the keys that are set', () => {
    const c = readConfig({ webSearch: { model: 'gpt-x', effort: 'high' } });
    assert.deepEqual(c, { ...DEFAULT_CONFIG, model: 'gpt-x', effort: 'high' });
  });

  it('reads enabled false', () => {
    assert.equal(readConfig({ webSearch: { enabled: false } }).enabled, false);
  });

  it('rejects a key of the wrong type as a config error naming the key', () => {
    for (const bad of [
      { enabled: 'no' },
      { model: 3 },
      { model: '' },
      { effort: 1 },
      { contextSize: true },
      { timeoutSeconds: 0 },
      { timeoutSeconds: 'x' },
    ]) {
      assert.throws(
        () => readConfig({ webSearch: bad }),
        (e: unknown) => e instanceof WebSearchError && e.kind === 'config' && e.message.includes(`webSearch.${Object.keys(bad)[0]}`),
      );
    }
  });

  it('rejects a webSearch value that is not an object', () => {
    assert.throws(
      () => readConfig({ webSearch: 'on' }),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'config',
    );
  });

  it('rejects an unknown key, to catch typos', () => {
    assert.throws(
      () => readConfig({ webSearch: { modle: 'x' } }),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'config' && e.message.includes('webSearch.modle'),
    );
  });
});

describe('buildRequestBody', () => {
  it('follows the ChatGPT-plan Responses contract', () => {
    const body = buildRequestBody({ query: 'q' }, config);
    assert.equal(body.model, 'm1');
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(typeof body.instructions, 'string');
    assert.deepEqual(body.input, [{ role: 'user', content: 'q' }]);
    assert.deepEqual(body.reasoning, { effort: 'low' });
    assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'medium' }]);
    assert.deepEqual(body.include, ['web_search_call.action.sources']);
    for (const unsupported of ['temperature', 'max_output_tokens', 'previous_response_id', 'metadata', 'user']) {
      assert.ok(!(unsupported in body), `${unsupported} must be omitted`);
    }
  });

  it('adds an allowed domain filter', () => {
    const body = buildRequestBody({ query: 'q', allowedDomains: ['github.com'] }, config);
    assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'medium', filters: { allowed_domains: ['github.com'] } }]);
  });

  it('adds a blocked domain filter', () => {
    const body = buildRequestBody({ query: 'q', blockedDomains: ['spam.example'] }, config);
    assert.deepEqual(body.tools, [{ type: 'web_search', search_context_size: 'medium', filters: { blocked_domains: ['spam.example'] } }]);
  });

  it('strips a scheme and path from filter domains', () => {
    const body = buildRequestBody({ query: 'q', allowedDomains: ['https://docs.github.com/en/x', ' nodejs.org '] }, config);
    assert.deepEqual((body.tools as { filters: unknown }[])[0].filters, { allowed_domains: ['docs.github.com', 'nodejs.org'] });
  });

  it('rejects allowed and blocked domains together as an input error', () => {
    assert.throws(
      () => buildRequestBody({ query: 'q', allowedDomains: ['a.com'], blockedDomains: ['b.com'] }, config),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'input',
    );
  });

  it('rejects an empty query as an input error', () => {
    assert.throws(
      () => buildRequestBody({ query: '  ' }, config),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'input',
    );
  });

  it('rejects an allowed domain that has no host as an input error instead of searching unrestricted', () => {
    assert.throws(
      () => buildRequestBody({ query: 'q', allowedDomains: ['https://'] }, config),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'input',
    );
  });

  it('rejects a blocked domain that has no host as an input error', () => {
    assert.throws(
      () => buildRequestBody({ query: 'q', blockedDomains: ['nodejs.org', ' '] }, config),
      (e: unknown) => e instanceof WebSearchError && e.kind === 'input',
    );
  });
});

describe('webSearch', () => {
  it('posts to the Responses endpoint with the bearer token', async () => {
    const calls: FetchCall[] = [];
    await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(ok(), calls) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
    assert.equal(calls[0].init.method, 'POST');
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get('authorization'), 'Bearer test-key-0123');
    assert.equal(headers.get('content-type'), 'application/json');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), buildRequestBody({ query: 'q' }, config));
  });

  it('uses a configured base URL', async () => {
    const calls: FetchCall[] = [];
    await webSearch(
      { query: 'q' },
      { apiKey: 'test-key-0123', baseUrl: 'https://proxy.example/v1/', config, fetch: fakeFetch(ok(), calls) },
    );
    assert.equal(calls[0].url, 'https://proxy.example/v1/responses');
  });

  it('returns the answer, citations, sources and queries from the stream', async () => {
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(ok()) });
    assert.equal(result.answer, 'Node 26.13.1 is the latest. ([nodejs.org](https://nodejs.org/a))');
    assert.deepEqual(result.citations, [{ title: 'Node.js Releases', url: 'https://nodejs.org/a' }]);
    assert.deepEqual(result.sources, ['https://nodejs.org/a', 'https://nodejs.org/b', 'https://nodejs.org/c']);
    assert.deepEqual(result.queries, ['node latest']);
    assert.equal(result.model, 'm1');
    assert.deepEqual(result.usage, { input: 100, output: 20 });
  });

  it('strips utm_source=openai from citation URLs that have a fragment', async () => {
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?utm_source=openai#sec';
    const text = sseBody([cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.citations, [{ title: 'Node.js Releases', url: 'https://nodejs.org/a#sec' }]);
  });

  it('strips utm_source=openai from search sources so a cited source is listed once', async () => {
    const tracked = structuredClone(searchCall);
    tracked.item.action.sources = [{ type: 'url', url: 'https://nodejs.org/a?utm_source=openai' }];
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?utm_source=openai';
    const text = sseBody([tracked, cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.sources, ['https://nodejs.org/a']);
  });

  it('keeps untouched query text and the fragment when stripping utm_source=openai from an opened page', async () => {
    const opened = structuredClone(openPage);
    opened.item.action.url = 'https://nodejs.org/x?flag&q=a%20b&utm_source=openai#sec';
    const text = sseBody([opened, message, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.sources, ['https://nodejs.org/x?flag&q=a%20b#sec', 'https://nodejs.org/a']);
  });

  it('keeps a valueless flag after a leading utm_source=openai pair is stripped from a citation', async () => {
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?utm_source=openai&flag#sec';
    const text = sseBody([cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.citations, [{ title: 'Node.js Releases', url: 'https://nodejs.org/a?flag#sec' }]);
  });

  it('lists a clean citation once when a search source is the same page with utm_source=openai', async () => {
    const tracked = structuredClone(searchCall);
    tracked.item.action.sources = [{ type: 'url', url: 'https://nodejs.org/a?q=a%20b&utm_source=openai#sec' }];
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?q=a%20b#sec';
    const text = sseBody([tracked, cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.sources, ['https://nodejs.org/a?q=a%20b#sec']);
  });

  it('keeps a query field whose key starts with a literal question mark', async () => {
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?flag&?utm_source=openai';
    const text = sseBody([cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.citations, [{ title: 'Node.js Releases', url: 'https://nodejs.org/a?flag&?utm_source=openai' }]);
  });

  it('omits the query when only empty fields remain after stripping utm_source=openai', async () => {
    const cited = structuredClone(message);
    cited.item.content[0].annotations[0].url = 'https://nodejs.org/a?utm_source=openai&#frag';
    const text = sseBody([cited, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.deepEqual(result.citations, [{ title: 'Node.js Releases', url: 'https://nodejs.org/a#frag' }]);
  });

  it('ignores event types it does not know', async () => {
    const text = sseBody([{ type: 'response.something_new', x: 1 }, searchCall, message, completed]);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.match(result.answer, /Node 26/);
  });

  it('reads CRLF-delimited events', async () => {
    const text = sseBody([searchCall, message, completed]).replaceAll('\n', '\r\n');
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(text)) });
    assert.match(result.answer, /Node 26/);
  });

  it('accepts multiple queries in one search action', async () => {
    const multi = { type: 'response.output_item.done', item: { type: 'web_search_call', action: { type: 'search', queries: ['a', 'b'] } } };
    const result = await webSearch(
      { query: 'q' },
      { apiKey: 'test-key-0123', config, fetch: fakeFetch(streamResponse(sseBody([multi, message, completed]))) },
    );
    assert.deepEqual(result.queries, ['a', 'b']);
  });

  describe('failures', () => {
    const run = (response: Response | (() => Response | Promise<Response>)) =>
      failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: fakeFetch(response) }));
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    it('reports a missing credential as an auth error', async () => {
      const e = await failure(webSearch({ query: 'q' }, { apiKey: undefined, config, fetch: fakeFetch(ok()) }));
      assert.equal(e.kind, 'auth');
      assert.match(e.message, /\/login/);
    });

    it('reports HTTP 401 as an auth error', async () => {
      const e = await run(json(401, { error: { code: 'token_expired', message: 'Provided authentication token is expired.' } }));
      assert.equal(e.kind, 'auth');
      assert.match(e.message, /token is expired/);
    });

    it('reports an unknown model as a config error naming webSearch.model', async () => {
      const e = await run(
        json(400, {
          detail: "The 'x' model is not supported",
          error: { code: 'model_not_found', message: "The 'x' model is not supported" },
        }),
      );
      assert.equal(e.kind, 'config');
      assert.match(e.message, /webSearch\.model/);
    });

    it('reports a rejected effort as a config error naming webSearch.effort', async () => {
      const e = await run(
        json(400, { error: { param: 'reasoning.effort', code: 'unsupported_value', message: "Unsupported value: 'none'" } }),
      );
      assert.equal(e.kind, 'config');
      assert.match(e.message, /webSearch\.effort/);
    });

    it('reports a rejected context size as a config error naming webSearch.contextSize', async () => {
      const e = await run(
        json(400, { error: { param: 'tools[0].search_context_size', code: 'invalid_value', message: "Invalid value: 'huge'" } }),
      );
      assert.equal(e.kind, 'config');
      assert.match(e.message, /webSearch\.contextSize/);
    });

    it('reports any other 4xx as a contract error that says how to turn the tool off', async () => {
      for (const [status, body] of [
        [400, { detail: 'Unsupported tool type: web_search' }],
        [400, { detail: 'Store must be set to false' }],
        [403, { detail: 'Forbidden' }],
        [404, { detail: 'Not found' }],
        [410, { detail: 'Gone' }],
      ] as const) {
        const e = await run(json(status, body));
        assert.equal(e.kind, 'contract', `HTTP ${status}`);
        assert.match(e.message, new RegExp(`HTTP ${status}`));
        assert.match(e.message, new RegExp(body.detail));
        assert.match(e.message, /\/websearch off/);
        assert.match(e.message, /"enabled": false/);
      }
    });

    it('reports the plan usage limit as a quota error', async () => {
      const e = await run(json(429, { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }));
      assert.equal(e.kind, 'quota');
      assert.match(e.message, /chatgpt\.com\/settings\/usage/);
    });

    it('reports another 429 as a rate limit', async () => {
      const e = await run(json(429, { error: { code: 'rate_limit_exceeded', message: 'slow down' } }));
      assert.equal(e.kind, 'unavailable');
    });

    it('reports 5xx as unavailable', async () => {
      const e = await run(json(503, { error: { code: 'subscription_sharing_usage_unavailable', message: 'try later' } }));
      assert.equal(e.kind, 'unavailable');
    });

    it('reports a network failure as unavailable', async () => {
      const e = await run(() => Promise.reject(new TypeError('fetch failed')));
      assert.equal(e.kind, 'unavailable');
      assert.match(e.message, /Could not reach OpenAI: the request failed \(TypeError\)/);
      assert.doesNotMatch(e.message, /fetch failed/);
    });

    it('reports a non-JSON error body with fixed text and the HTTP status, never the body', async () => {
      const e = await run(new Response('<html>gone</html>', { status: 410 }));
      assert.equal(e.kind, 'contract');
      assert.match(e.message, /HTTP 410/);
      assert.doesNotMatch(e.message, /gone/);
    });

    it('reports a stream without a terminal event as a contract error', async () => {
      const e = await run(streamResponse(sseBody([searchCall, message])));
      assert.equal(e.kind, 'contract');
      assert.match(e.message, /response\.completed/);
    });

    it('reports a 200 JSON body instead of a stream as a contract error', async () => {
      const e = await run(json(200, { output: [] }));
      assert.equal(e.kind, 'contract');
    });

    it('reports a malformed data line as a contract error', async () => {
      const e = await run(streamResponse('data: {not json\n\n'));
      assert.equal(e.kind, 'contract');
    });

    it('reports a completed response without an answer message as a contract error', async () => {
      const e = await run(streamResponse(sseBody([searchCall, completed])));
      assert.equal(e.kind, 'contract');
      assert.match(e.message, /answer/);
    });

    it('reports a message without output_text as a contract error', async () => {
      const odd = { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text_v2', body: 'x' }] } };
      const e = await run(streamResponse(sseBody([odd, completed])));
      assert.equal(e.kind, 'contract');
    });

    it('reports a usage limit inside the stream as a quota error', async () => {
      const failed = {
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } },
      };
      const e = await run(streamResponse(sseBody([searchCall, failed])));
      assert.equal(e.kind, 'quota');
    });

    it('reports usage unavailable inside the stream as unavailable', async () => {
      const failed = {
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'subscription_sharing_usage_unavailable', message: 'later' } },
      };
      const e = await run(streamResponse(sseBody([failed])));
      assert.equal(e.kind, 'unavailable');
    });

    it('reports another failed response as upstream with its code', async () => {
      const failed = { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } };
      const e = await run(streamResponse(sseBody([failed])));
      assert.equal(e.kind, 'upstream');
      assert.match(e.message, /server_error/);
    });

    it('reports an error event as upstream', async () => {
      const e = await run(streamResponse(sseBody([{ type: 'error', code: 'server_error', message: 'boom' }])));
      assert.equal(e.kind, 'upstream');
      assert.match(e.message, /boom/);
    });

    it('reports an incomplete response as upstream with its reason', async () => {
      const incomplete = {
        type: 'response.incomplete',
        response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      };
      const e = await run(streamResponse(sseBody([incomplete])));
      assert.equal(e.kind, 'upstream');
      assert.match(e.message, /max_output_tokens/);
    });

    it('reports an incomplete response whose reason is not a string as upstream with no reason text', async () => {
      const incomplete = {
        type: 'response.incomplete',
        response: { status: 'incomplete', incomplete_details: { reason: { toString: null } } },
      };
      const e = await run(streamResponse(sseBody([incomplete])));
      assert.equal(e.kind, 'upstream');
      assert.match(e.message, /unknown reason/);
    });

    it('redacts the fallback reason of an incomplete response when it matches the credential', async () => {
      const incomplete = { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: {} } };
      const e = await failure(
        webSearch({ query: 'q' }, { apiKey: 'unknown reason', config, fetch: fakeFetch(streamResponse(sseBody([incomplete]))) }),
      );
      assert.equal(e.kind, 'upstream');
      assert.doesNotMatch(e.message, /unknown reason/);
    });

    it('reports a timeout', async () => {
      const slow = { ...config, timeoutSeconds: 0.05 };
      const hang = (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: slow, fetch: hang }));
      assert.equal(e.kind, 'timeout');
      assert.match(e.message, /webSearch\.timeoutSeconds/);
    });

    it('reports a caller abort as aborted', async () => {
      const controller = new AbortController();
      const hang = (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
      const pending = failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch: hang, signal: controller.signal }));
      controller.abort();
      assert.equal((await pending).kind, 'aborted');
    });
  });

  describe('a stream that stays open after response.completed', () => {
    // Mirrors real fetch: the body errors when the request signal aborts, and stays open otherwise.
    function openStream(events: unknown[]) {
      const state = { cancelled: false };
      const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sseBody(events)));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          },
          cancel() {
            state.cancelled = true;
          },
        });
        return new Response(body, { status: 200 });
      };
      return { fetch, state };
    }

    it('returns the answer at response.completed without waiting for the stream to close', async () => {
      const { fetch } = openStream([searchCall, message, completed]);
      const deadline = { ...config, timeoutSeconds: 1 };
      const started = Date.now();
      const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: deadline, fetch });
      assert.ok(Date.now() - started < 500, `took ${Date.now() - started}ms; expected to finish at response.completed`);
      assert.equal(result.answer, 'Node 26.13.1 is the latest. ([nodejs.org](https://nodejs.org/a))');
      assert.deepEqual(result.usage, { input: 100, output: 20 });
    });

    it('releases the response body once response.completed arrives', async () => {
      const { fetch, state } = openStream([searchCall, message, completed]);
      const deadline = { ...config, timeoutSeconds: 1 };
      await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: deadline, fetch }).catch(() => undefined);
      assert.equal(state.cancelled, true);
    });
  });
});

describe('webSearch stream and error-body bounds', () => {
  const MAX_EVENT_BYTES = 1048576;
  const MAX_ERROR_BODY_BYTES = 65536;
  const encoder = new TextEncoder();

  // Serves `bytes` in chunks of `chunkSize` on demand, counts what the reader pulled, and errors
  // the body when the request signal aborts, as real fetch does.
  function chunkedFetch(bytes: Uint8Array | (() => Uint8Array), chunkSize: number, init: ResponseInit = { status: 200 }) {
    const state = { pulled: 0, cancelled: false };
    const fetch = async (_url: string | URL | Request, req?: RequestInit) => {
      let offset = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            req?.signal?.addEventListener('abort', () => controller.error(req.signal?.reason));
          },
          async pull(controller) {
            // Yields to timers so an endless body cannot starve the deadline.
            await new Promise((resolve) => setImmediate(resolve));
            const chunk = typeof bytes === 'function' ? bytes() : bytes.subarray(offset, offset + chunkSize);
            if (chunk.length === 0) return controller.close();
            offset += chunk.length;
            state.pulled += chunk.length;
            controller.enqueue(chunk);
          },
          cancel() {
            state.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, init);
    };
    return { fetch, state };
  }

  // A message event whose block (the bytes between delimiters) is exactly `size` bytes of ASCII.
  function messageBlockOfSize(size: number): { block: string; text: string } {
    const make = (text: string) => {
      const event = { ...message, item: { ...message.item, content: [{ type: 'output_text', text, annotations: [] }] } };
      return `event: ${event.type}\ndata: ${JSON.stringify(event)}`;
    };
    const base = make('').length;
    const text = 'a'.repeat(size - base);
    const block = make(text);
    assert.equal(encoder.encode(block).length, size);
    return { block, text };
  }

  const withDeadline = { ...config, timeoutSeconds: 5 };

  it('accepts an event of exactly the 1 MiB limit', async () => {
    const { block, text } = messageBlockOfSize(MAX_EVENT_BYTES);
    const bytes = encoder.encode(`${block}\n\n${sseBody([completed])}`);
    const { fetch } = chunkedFetch(bytes, 65536);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: withDeadline, fetch });
    assert.equal(result.answer, text);
  });

  it('fails a search whose event exceeds 1 MiB as a contract error naming the limit', async () => {
    const { block } = messageBlockOfSize(MAX_EVENT_BYTES + 1);
    const bytes = encoder.encode(`${block}\n\n${sseBody([completed])}`);
    const { fetch } = chunkedFetch(bytes, 65536);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: withDeadline, fetch }));
    assert.equal(e.kind, 'contract');
    assert.match(e.message, /1 MiB|1048576 bytes/);
  });

  it('stops reading and releases the body once an undelimited event passes 1 MiB', async () => {
    const chunk = encoder.encode('a'.repeat(65536));
    let first = true;
    const { fetch, state } = chunkedFetch(() => {
      if (!first) return chunk;
      first = false;
      return encoder.encode('event: response.output_item.done\ndata: "');
    }, 65536);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 2 }, fetch }));
    assert.equal(e.kind, 'contract');
    assert.match(e.message, /1 MiB|1048576 bytes/);
    assert.ok(state.pulled <= MAX_EVENT_BYTES + 2 * chunk.length, `pulled ${state.pulled} bytes`);
    assert.equal(state.cancelled, true);
  });

  it('reads at most 64 KiB of an error body, then releases it and reports fixed text, never the truncated body', async () => {
    const chunk = encoder.encode('x'.repeat(16384));
    const { fetch, state } = chunkedFetch(() => chunk, chunk.length, { status: 500, statusText: 'Internal Server Error' });
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 2 }, fetch }));
    assert.equal(e.kind, 'unavailable');
    assert.match(e.message, /HTTP 500/);
    assert.doesNotMatch(e.message, /xxx/);
    assert.ok(state.pulled <= MAX_ERROR_BODY_BYTES + chunk.length, `pulled ${state.pulled} bytes`);
    assert.equal(state.cancelled, true);
  });

  it('redacts a credential the error body splits across chunks of any size', async () => {
    const key = 'sk-split-SECRET-4321';
    const bytes = encoder.encode(JSON.stringify({ error: { message: `a sk-split-S ${key} b ${key}${key} c` } }));
    for (let size = 1; size <= 24; size++) {
      const { fetch } = chunkedFetch(bytes, size, { status: 401 });
      const e = await failure(webSearch({ query: 'q' }, { apiKey: key, config: { ...config, timeoutSeconds: 2 }, fetch }));
      assert.ok(e.message.includes('a sk-split-S [secret] b [secret][secret] c'), `chunk size ${size}: ${e.message}`);
    }
  });

  it('parses events split across one-byte chunks, including split UTF-8 sequences and CRLF and LF delimiters', async () => {
    const answer = 'Node 26 — último 最新版 ✓ 🚀';
    const multibyte = { ...message, item: { ...message.item, content: [{ type: 'output_text', text: answer, annotations: [] }] } };
    const events = [searchCall, multibyte, completed].map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}`);
    const text = `${events[0]}\r\n\r\n${events[1]}\n\n${events[2]}\r\n\r\n`;
    const bytes = encoder.encode(text);
    assert.ok(bytes.length > text.length, 'the fixture must contain multi-byte UTF-8 sequences');
    const { fetch } = chunkedFetch(bytes, 1);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: withDeadline, fetch });
    assert.equal(result.answer, answer);
    assert.deepEqual(result.queries, ['node latest']);
    assert.deepEqual(result.usage, { input: 100, output: 20 });
  });

  // Contract seam: `sseEvents(body, stats?)` is exported from search.ts and adds every byte its delimiter scan
  // examines to `stats.scannedBytes`. Single-pass scanning means the total equals the body length.
  it('scans each byte of a large event delivered in small chunks exactly once', { timeout: 30_000 }, async () => {
    const sseEvents = (search as Record<string, unknown>).sseEvents as
      | ((body: ReadableStream<Uint8Array>, stats?: { scannedBytes: number }) => AsyncIterable<Record<string, unknown>>)
      | undefined;
    assert.equal(typeof sseEvents, 'function', 'search.ts must export sseEvents(body, stats?)');
    const { block } = messageBlockOfSize(MAX_EVENT_BYTES);
    const bytes = encoder.encode(`${block}\n\n${sseBody([completed])}`);
    const { fetch } = chunkedFetch(bytes, 64);
    const response = await fetch('https://example.test');
    const stats = { scannedBytes: 0 };
    const types: unknown[] = [];
    for await (const event of sseEvents!(response.body!, stats)) types.push(event.type);
    assert.deepEqual(types, ['response.output_item.done', 'response.completed']);
    assert.equal(stats.scannedBytes, bytes.length);
  });
});

describe('WebSearchError', () => {
  it('marks contract, auth and config errors as loud', () => {
    for (const kind of ['contract', 'auth', 'config'] as const) assert.equal(new WebSearchError(kind, 'x').loud, true, kind);
    for (const kind of ['input', 'quota', 'unavailable', 'upstream', 'timeout', 'aborted'] as const)
      assert.equal(new WebSearchError(kind, 'x').loud, false, kind);
  });

  it('prefixes the message with the tool name and kind', () => {
    assert.match(new WebSearchError('contract', 'detail').message, /^WebSearch failed \(contract\): detail/);
  });
});

describe('formatResult', () => {
  const result: SearchResult = {
    answer: 'The answer.',
    citations: [{ title: 'Doc A', url: 'https://a.example/x' }],
    sources: ['https://a.example/x', 'https://b.example/y'],
    queries: ['q1'],
    model: 'm1',
  };

  it('gives the answer followed by numbered sources, cited ones first', () => {
    assert.equal(
      formatResult(result),
      ['The answer.', '', 'Sources:', '1. Doc A - https://a.example/x', '2. https://b.example/y'].join('\n'),
    );
  });

  it('omits the sources section when there are none', () => {
    assert.equal(formatResult({ ...result, citations: [], sources: [] }), 'The answer.');
  });

  it('caps the source list', () => {
    const sources = Array.from({ length: 50 }, (_, i) => `https://s${i}.example`);
    const text = formatResult({ ...result, citations: [], sources });
    assert.equal(text.split('\n').filter((l) => /^\d+\. /.test(l)).length, 20);
    assert.match(text, /30 more sources omitted/);
  });
});

describe('webSearch trailing events, credential lookup and stalled error bodies', () => {
  const encoder = new TextEncoder();
  const answerText = 'Node 26.13.1 is the latest. ([nodejs.org](https://nodejs.org/a))';

  function singleChunkFetch(text: string) {
    const state = { cancelled: false };
    const fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(text));
          },
          cancel() {
            state.cancelled = true;
          },
        }),
        { status: 200 },
      );
    return { fetch, state };
  }

  it('returns the answer when an oversized unfinished event follows response.completed in the same chunk', async () => {
    const tail = `data: "${'a'.repeat(1048576 + 16)}`;
    const { fetch, state } = singleChunkFetch(sseBody([searchCall, message, completed]) + tail);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 2 }, fetch });
    assert.equal(result.answer, answerText);
    assert.equal(state.cancelled, true);
  });

  it('returns the answer when a malformed event follows response.completed in the same chunk', async () => {
    const { fetch } = singleChunkFetch(`${sseBody([searchCall, message, completed])}data: {oops\n\n`);
    const result = await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 2 }, fetch });
    assert.equal(result.answer, answerText);
  });

  describe('credential resolution', () => {
    it('does not start credential resolution when the search is already cancelled', async () => {
      const controller = new AbortController();
      controller.abort();
      let calls = 0;
      const e = await failure(
        webSearch(
          { query: 'q' },
          {
            config,
            signal: controller.signal,
            resolveCredential: async () => {
              calls++;
              return { apiKey: 'test-key-0123' };
            },
          },
        ),
      );
      assert.equal(e.kind, 'aborted');
      assert.equal(calls, 0);
    });

    it('observes a credential lookup that rejects after the search was cancelled', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const controller = new AbortController();
        let rejectAuth!: (error: Error) => void;
        const pending = webSearch(
          { query: 'q' },
          {
            config,
            signal: controller.signal,
            resolveCredential: () => new Promise((_resolve, reject) => (rejectAuth = reject)),
          },
        );
        controller.abort();
        assert.equal((await failure(pending)).kind, 'aborted');
        rejectAuth(new Error('late refresh failure'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    it('propagates a rejected credential lookup unchanged', async () => {
      const original = new Error('refresh failed');
      const error = await webSearch({ query: 'q' }, { config, resolveCredential: () => Promise.reject(original) }).catch((e) => e);
      assert.equal(error, original);
    });

    it('propagates a synchronously throwing credential lookup unchanged', async () => {
      const original = new Error('registry broken');
      const resolveCredential = (): Promise<{ apiKey: string }> => {
        throw original;
      };
      const error = await webSearch({ query: 'q' }, { config, resolveCredential }).catch((e) => e);
      assert.equal(error, original);
    });
  });

  describe('a stalled HTTP error body', () => {
    // The body never delivers and ignores the request signal, so only the search itself can stop the read.
    function stalledError(status: number) {
      const state = { cancelled: false };
      const fetch = async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              state.cancelled = true;
            },
          }),
          { status },
        );
      return { fetch, state };
    }

    it('reports the deadline instead of the HTTP error', async () => {
      const { fetch, state } = stalledError(401);
      const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 0.1 }, fetch }));
      assert.equal(e.kind, 'timeout');
      assert.equal(state.cancelled, true);
    });

    it('reports cancellation instead of the HTTP error', async () => {
      const { fetch } = stalledError(401);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch, signal: controller.signal }));
      assert.equal(e.kind, 'aborted');
    });
  });
});

describe('webSearch cancellation and body release', () => {
  // The body never delivers and ignores the request signal, so only the search itself can stop the read.
  function stalled(status: number) {
    const state: { body?: ReadableStream<Uint8Array>; cancelled: boolean } = { cancelled: false };
    const fetch = async () => {
      state.body = new ReadableStream<Uint8Array>({
        cancel() {
          state.cancelled = true;
        },
      });
      return new Response(state.body, { status });
    };
    return { fetch, state };
  }

  it('reports cancellation with a WebSearchError abort reason during a stalled HTTP error body', async () => {
    const { fetch } = stalled(401);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new WebSearchError('auth', 'custom reason')), 20);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch, signal: controller.signal }));
    assert.equal(e.kind, 'aborted');
  });

  it('reports cancellation with a WebSearchError abort reason during a stalled event stream', async () => {
    const { fetch } = stalled(200);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new WebSearchError('contract', 'custom reason')), 20);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config, fetch, signal: controller.signal }));
    assert.equal(e.kind, 'aborted');
  });

  it('stops a stalled successful body at the deadline even when fetch ignores the signal', async () => {
    const { fetch, state } = stalled(200);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 0.1 }, fetch }));
    assert.equal(e.kind, 'timeout');
    assert.equal(state.cancelled, true);
    assert.equal(state.body?.locked, false);
  });

  it('releases the error body lock after a cancelled read', async () => {
    const { fetch, state } = stalled(401);
    const e = await failure(webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 0.1 }, fetch }));
    assert.equal(e.kind, 'timeout');
    assert.equal(state.body?.locked, false);
  });

  it('releases the event stream lock when the search ends at response.completed', async () => {
    const encoder = new TextEncoder();
    let body!: ReadableStream<Uint8Array>;
    const fetch = async () => {
      body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseBody([searchCall, message, completed])));
        },
      });
      return new Response(body, { status: 200 });
    };
    await webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 2 }, fetch });
    assert.equal(body.locked, false);
  });
});

describe('webSearch aborted before fetch returns', () => {
  for (const status of [200, 401]) {
    it(`reports cancellation and releases a stalled ${status} body when fetch ignores an earlier abort`, async () => {
      const controller = new AbortController();
      const state: { body?: ReadableStream<Uint8Array> } = {};
      const fetch = async () => {
        controller.abort();
        state.body = new ReadableStream<Uint8Array>();
        return new Response(state.body, { status });
      };
      const e = await failure(
        webSearch({ query: 'q' }, { apiKey: 'test-key-0123', config: { ...config, timeoutSeconds: 5 }, fetch, signal: controller.signal }),
      );
      assert.equal(e.kind, 'aborted');
      assert.equal(state.body?.locked, false);
    });
  }
});
