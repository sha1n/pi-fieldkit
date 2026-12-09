import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';
import { keepEventLoopAlive } from './helpers/keep-alive.ts';

registerPiStubs();
keepEventLoopAlive();
const { default: webSearchExtension } = await import('../extensions/web-search/index.ts');
const { WebSearchError } = await import('../extensions/web-search/errors.ts');

type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };
type Tool = {
  name: string;
  execute(
    toolCallId: string,
    params: { query: string; allowed_domains?: string[]; blocked_domains?: string[] },
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ): Promise<ToolResult>;
};
type Auth = { auth: { apiKey?: string; baseUrl?: string }; source?: string } | undefined;
type Model = { provider: string; api: string; id: string; baseUrl?: string };
type FetchCall = { url: string; init: RequestInit };

/** Pi's built-in `openai` provider, which points at OpenAI's own endpoint. */
const OPENAI_PROVIDER = { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', auth: {} };

const INSTRUCTIONS =
  'You are a web search tool for a coding agent. Search the web for the request and answer it concisely and factually. ' +
  'Prefer primary sources such as official documentation, specifications, source repositories and release notes. ' +
  'Cite the source of every claim inline. Say so plainly when the search does not answer the request.';

const ANSWER = 'Node 26 is the latest.\nSecond line.';
const NODE_URL = 'https://nodejs.org/en/blog/release';
const GITHUB_URL = 'https://github.com/nodejs/node/releases';
const QUERY = 'node latest release';

// ---- SSE builders ----

function namedSse(events: { type: string; [key: string]: unknown }[]): Response {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function dataSse(chunks: unknown[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function rawSse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// ---- Anthropic Messages stream fixtures ----

function anthropicMessageStart(model: string) {
  return {
    type: 'message_start',
    message: {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 2100, output_tokens: 3 },
    },
  };
}

const anthropicStop = [
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 20, server_tool_use: { web_search_requests: 1 } },
  },
  { type: 'message_stop' },
];

function anthropicTextBlock(index: number, text: string) {
  return [
    { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index },
  ];
}

/** A realistic search turn; `queryInStart` puts the query in the block start instead of input_json_delta events. */
function anthropicAnswerEvents(model: string, queryInStart: boolean) {
  const toolUse = queryInStart
    ? [
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srvtoolu_01', name: 'web_search', input: { query: QUERY } },
        },
      ]
    : [
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srvtoolu_01', name: 'web_search', input: {} },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query": "node' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' latest release"}' } },
      ];
  return [
    anthropicMessageStart(model),
    ...toolUse,
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_01',
        content: [
          { type: 'web_search_result', url: NODE_URL, title: 'Node.js Releases', encrypted_content: 'enc1', page_age: null },
          { type: 'web_search_result', url: GITHUB_URL, title: 'Releases · nodejs/node', encrypted_content: 'enc2' },
        ],
      },
    },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '', citations: [] } },
    {
      type: 'content_block_delta',
      index: 2,
      delta: {
        type: 'citations_delta',
        citation: {
          type: 'web_search_result_location',
          url: NODE_URL,
          title: 'Node.js Releases',
          encrypted_index: 'idx1',
          cited_text: 'Node 26 is the Current release',
        },
      },
    },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Node 26 is ' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'the latest.\nSecond line.' } },
    { type: 'content_block_stop', index: 2 },
    ...anthropicStop,
  ];
}

// ---- Gemini streamGenerateContent fixtures ----

function googleAnswerChunks(model: string) {
  return [
    {
      candidates: [{ content: { parts: [{ text: 'Planning the search.', thought: true }], role: 'model' }, index: 0 }],
      modelVersion: model,
    },
    { candidates: [{ content: { parts: [{ text: 'Node 26 is ' }], role: 'model' }, index: 0 }], modelVersion: model },
    {
      candidates: [
        {
          content: { parts: [{ text: 'the latest.\nSecond line.' }], role: 'model' },
          finishReason: 'STOP',
          index: 0,
          groundingMetadata: {
            webSearchQueries: [QUERY],
            searchEntryPoint: { renderedContent: '<div></div>' },
            groundingChunks: [{ web: { uri: NODE_URL, title: 'nodejs.org' } }, { web: { uri: GITHUB_URL, title: 'github.com' } }],
            groundingSupports: [
              { segment: { startIndex: 0, endIndex: 22, text: 'Node 26 is the latest.' }, groundingChunkIndices: [0, 1] },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 2100, candidatesTokenCount: 20, totalTokenCount: 2300 },
      modelVersion: model,
    },
  ];
}

// ---- xAI Responses stream fixtures (OpenAI Responses shape) ----

function xaiAnswerEvents(model: string, answer = ANSWER, withSearch = true) {
  return [
    { type: 'response.created', response: { model } },
    ...(withSearch
      ? [
          {
            type: 'response.output_item.done',
            item: {
              type: 'web_search_call',
              status: 'completed',
              action: { type: 'search', query: QUERY, sources: [{ type: 'url', url: GITHUB_URL }] },
            },
          },
        ]
      : []),
    {
      type: 'response.output_item.done',
      item: {
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: answer,
            annotations: withSearch
              ? [{ type: 'url_citation', url: NODE_URL, title: 'Node.js Releases', start_index: 0, end_index: 4 }]
              : [],
          },
        ],
      },
    },
    { type: 'response.completed', response: { model, status: 'completed', output: [], usage: { input_tokens: 2100, output_tokens: 20 } } },
  ];
}

// ---- Provider table ----

interface ProviderCase {
  route: string;
  /** Provider name the error messages must contain. */
  name: RegExp;
  model: Model;
  apiKey: string;
  url: string;
  /** auth.auth.baseUrl with a trailing slash, and the URL it must produce. */
  proxyBase: string;
  proxyUrl: string;
  checkAuthHeaders(headers: Headers): void;
  body(query: string): Record<string, unknown>;
  success(): Response;
  expectedText: string;
  expectedDetails: Record<string, unknown>;
  errorBody(status: number): unknown;
  /** An answer-only stream whose answer text is `answer`, with no sources. */
  answerOnly(answer: string): Response;
  /** A stream reporting a provider-side failure, and the kinds it may map to. */
  providerFailure: { response: () => Response; kinds: string[]; detail: RegExp };
}

function anthropicErrorBody(status: number) {
  const type =
    status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 429 ? 'rate_limit_error' : 'api_error';
  return { type: 'error', error: { type, message: `upstream said ${status}` } };
}

function anthropicLike(route: 'anthropic' | 'deepseek'): ProviderCase {
  const isAnthropic = route === 'anthropic';
  const model: Model = isAnthropic
    ? { provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com' }
    : { provider: 'deepseek', api: 'openai-completions', id: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' };
  const apiKey = isAnthropic ? 'sk-ant-api03-key' : 'sk-deepseek-key';
  return {
    route,
    name: isAnthropic ? /Anthropic/ : /DeepSeek/,
    model,
    apiKey,
    url: isAnthropic ? 'https://api.anthropic.com/v1/messages' : 'https://api.deepseek.com/anthropic/v1/messages',
    proxyBase: 'https://proxy.example/v1/',
    proxyUrl: isAnthropic ? 'https://proxy.example/v1/messages' : 'https://proxy.example/anthropic/v1/messages',
    checkAuthHeaders(headers) {
      assert.equal(headers.get('x-api-key'), apiKey);
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
      assert.equal(headers.get('authorization'), null, 'Anthropic-style routes must not send authorization');
    },
    body: (query) => ({
      model: model.id,
      max_tokens: 4096,
      stream: true,
      system: INSTRUCTIONS,
      messages: [{ role: 'user', content: query }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
    }),
    success: () => namedSse(anthropicAnswerEvents(model.id, !isAnthropic)),
    expectedText: `${ANSWER}\n\nSources:\n1. Node.js Releases - ${NODE_URL}\n2. ${GITHUB_URL}`,
    expectedDetails: {
      model: model.id,
      queries: [QUERY],
      sources: [NODE_URL, GITHUB_URL],
      citations: [{ title: 'Node.js Releases', url: NODE_URL }],
      usage: { input: 2100, output: 20 },
    },
    errorBody: anthropicErrorBody,
    answerOnly: (answer) => namedSse([anthropicMessageStart(model.id), ...anthropicTextBlock(0, answer), ...anthropicStop]),
    providerFailure: {
      response: () =>
        namedSse([anthropicMessageStart(model.id), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }] as {
          type: string;
        }[]),
      kinds: ['unavailable'],
      detail: /Overloaded|overloaded_error/,
    },
  };
}

const google: ProviderCase = (() => {
  const model: Model = {
    provider: 'google',
    api: 'google-generative-ai',
    id: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  };
  const apiKey = 'AIza-google-key';
  const status = (code: number) =>
    code === 401 ? 'UNAUTHENTICATED' : code === 403 ? 'PERMISSION_DENIED' : code === 429 ? 'RESOURCE_EXHAUSTED' : 'INTERNAL';
  return {
    route: 'google',
    name: /Google/,
    model,
    apiKey,
    url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    proxyBase: 'https://proxy.example/v1beta/',
    proxyUrl: 'https://proxy.example/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    checkAuthHeaders(headers) {
      assert.equal(headers.get('x-goog-api-key'), apiKey);
    },
    body: (query) => ({
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [{ text: query }] }],
      tools: [{ google_search: {} }],
    }),
    success: () => dataSse(googleAnswerChunks(model.id)),
    expectedText: `${ANSWER}\n\nSources:\n1. nodejs.org - ${NODE_URL}\n2. github.com - ${GITHUB_URL}`,
    expectedDetails: {
      model: model.id,
      queries: [QUERY],
      sources: [NODE_URL, GITHUB_URL],
      citations: [
        { title: 'nodejs.org', url: NODE_URL },
        { title: 'github.com', url: GITHUB_URL },
      ],
      usage: { input: 2100, output: 20 },
    },
    errorBody: (code) => ({ error: { code, message: `upstream said ${code}`, status: status(code) } }),
    answerOnly: (answer) =>
      dataSse([
        {
          candidates: [{ content: { parts: [{ text: answer }], role: 'model' }, finishReason: 'STOP', index: 0 }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5000 },
          modelVersion: model.id,
        },
      ]),
    providerFailure: {
      response: () =>
        dataSse([
          {
            candidates: [{ content: { parts: [], role: 'model' }, finishReason: 'SAFETY', index: 0 }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0 },
            modelVersion: model.id,
          },
        ]),
      kinds: ['upstream'],
      detail: /SAFETY/,
    },
  };
})();

const xai: ProviderCase = (() => {
  const model: Model = { provider: 'xai', api: 'openai-responses', id: 'grok-4', baseUrl: 'https://api.x.ai/v1' };
  const apiKey = 'xai-key';
  return {
    route: 'xai',
    name: /xAI/,
    model,
    apiKey,
    url: 'https://api.x.ai/v1/responses',
    proxyBase: 'https://proxy.example/v1/',
    proxyUrl: 'https://proxy.example/v1/responses',
    checkAuthHeaders(headers) {
      assert.equal(headers.get('authorization'), `Bearer ${apiKey}`);
    },
    body: (query) => ({
      model: model.id,
      input: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: query },
      ],
      tools: [{ type: 'web_search' }],
      stream: true,
      store: false,
    }),
    success: () => namedSse(xaiAnswerEvents(model.id)),
    expectedText: `${ANSWER}\n\nSources:\n1. Node.js Releases - ${NODE_URL}\n2. ${GITHUB_URL}`,
    expectedDetails: {
      model: model.id,
      queries: [QUERY],
      sources: [GITHUB_URL, NODE_URL],
      citations: [{ title: 'Node.js Releases', url: NODE_URL }],
      usage: { input: 2100, output: 20 },
    },
    errorBody: (status) => ({ code: `status ${status}`, error: `upstream said ${status}` }),
    answerOnly: (answer) => namedSse(xaiAnswerEvents(model.id, answer, false)),
    providerFailure: {
      response: () =>
        namedSse([
          { type: 'response.created', response: { model: model.id } },
          { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'search backend failed' } } },
        ]),
      kinds: ['upstream'],
      detail: /search backend failed|server_error/,
    },
  };
})();

const providers: ProviderCase[] = [anthropicLike('anthropic'), anthropicLike('deepseek'), google, xai];

// ---- Harness ----

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[];
let respond: (init: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  fetchCalls = [];
  respond = () => new Response('unexpected request', { status: 599 });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init: init ?? {} });
    const signal = init?.signal;
    if (signal?.aborted) throw signal.reason;
    return respond(init ?? {});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function mount(p: ProviderCase, options: { settings?: unknown; auth?: Auth } = {}) {
  const state = {
    settings: options.settings ?? {},
    auth: options.auth ?? ({ auth: { apiKey: p.apiKey }, source: 'stored credential' } as Auth),
    authProviders: [] as string[],
    notifications: [] as [string, string][],
  };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool }>();
  const { pi } = fakePi({
    getSettings: () => rawSettings(state.settings),
    getActiveTools: () => ['read', 'WebSearch'],
    setActiveTools: () => {},
    ...registered.members,
    registerTool(definition) {
      tools.push(registered.tool(definition));
    },
  });
  webSearchExtension(pi);
  const ctx = {
    model: { ...p.model },
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry: {
      getProviderAuth: async (provider: string) => {
        state.authProviders.push(provider);
        return state.auth;
      },
      getProvider: (provider: string) => (provider === 'openai' ? OPENAI_PROVIDER : undefined),
    },
  };
  assert.equal(tools.length, 1);
  const tool = tools[0];
  const run = (params: Parameters<Tool['execute']>[1], signal?: AbortSignal) => tool.execute('call-1', params, signal, undefined, ctx);
  return { state, ctx, run };
}

async function rejection(promise: Promise<unknown>): Promise<InstanceType<typeof WebSearchError>> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof WebSearchError, `expected WebSearchError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

/** Request-shape tests inspect the request only; the outcome is covered by the success and failure tests. */
async function settle(promise: Promise<unknown>): Promise<void> {
  await promise.catch(() => undefined);
}

function headersOf(call: FetchCall): Headers {
  return new Headers(call.init.headers as ConstructorParameters<typeof Headers>[0]);
}

function bodyOf(call: FetchCall): Record<string, any> {
  return JSON.parse(String(call.init.body)) as Record<string, any>;
}

/** The single request went to the native endpoint; asserted first so an unimplemented route fails here. */
function assertNativeRequest(p: ProviderCase, url = p.url): FetchCall {
  assert.equal(fetchCalls.length, 1, `expected one request, got ${fetchCalls.map((c) => c.url).join(', ')}`);
  assert.equal(fetchCalls[0].url, url);
  return fetchCalls[0];
}

function assertNativeMessage(p: ProviderCase, message: string) {
  assert.match(message, p.name, `message does not name the provider: ${message}`);
  assert.doesNotMatch(message, /ChatGPT/);
  assert.doesNotMatch(message, /Sign in with/);
  assert.doesNotMatch(message, /\/login[^.]*OpenAI/);
}

function hang(init: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

function boundedAnswer(answer: string): string {
  const size = Buffer.byteLength(answer, 'utf8');
  const marker = `\n(answer truncated from ${size} bytes)`;
  return `${answer.slice(0, 16 * 1024 - Buffer.byteLength(marker, 'utf8'))}${marker}`;
}

// ---- Tests ----

for (const p of providers) {
  describe(`WebSearch native route: ${p.route}`, () => {
    describe('request', () => {
      it(`posts to the ${p.route} endpoint with the ${p.model.provider} credential`, async () => {
        const mounted = mount(p);
        respond = () => p.success();
        await settle(mounted.run({ query: 'latest node?' }));
        assert.deepEqual(mounted.state.authProviders, [p.model.provider]);
        const call = assertNativeRequest(p);
        assert.equal(call.init.method, 'POST');
      });

      it('sends the API key, JSON and SSE headers and none of the forbidden headers', async () => {
        const mounted = mount(p);
        respond = () => p.success();
        await settle(mounted.run({ query: 'latest node?' }));
        const headers = headersOf(assertNativeRequest(p));
        p.checkAuthHeaders(headers);
        assert.equal(headers.get('content-type'), 'application/json');
        if (p.route !== 'google') assert.equal(headers.get('accept'), 'text/event-stream');
        assert.equal(headers.get('anthropic-beta'), null);
        assert.equal(headers.get('x-app'), null);
        assert.equal(headers.get('originator'), null);
        assert.equal(headers.get('chatgpt-account-id'), null);
        assert.doesNotMatch(headers.get('user-agent') ?? '', /claude-cli/);
      });

      it('sends the contract body with the session model and the trimmed query', async () => {
        const mounted = mount(p);
        respond = () => p.success();
        await settle(mounted.run({ query: '  latest node?  ' }));
        assert.deepEqual(bodyOf(assertNativeRequest(p)), p.body('latest node?'));
      });

      it('uses the credential base URL over the model base URL, without trailing slashes', async () => {
        const mounted = mount(p, { auth: { auth: { apiKey: p.apiKey, baseUrl: p.proxyBase }, source: 'stored credential' } });
        respond = () => p.success();
        await settle(mounted.run({ query: 'q' }));
        assert.deepEqual(mounted.state.authProviders, [p.model.provider]);
        assert.deepEqual(bodyOf(assertNativeRequest(p, p.proxyUrl)), p.body('q'));
      });

      it('refuses redirects with redirect: "error"', async () => {
        const mounted = mount(p);
        respond = () => p.success();
        await settle(mounted.run({ query: 'q' }));
        assert.equal(assertNativeRequest(p).init.redirect, 'error');
      });

      it('does not follow a redirect and reports it as an error naming the provider', async () => {
        const mounted = mount(p);
        // Mimics fetch: `redirect: 'error'` rejects on a 3xx; otherwise the redirect is followed to another origin.
        respond = (init) => {
          if (init.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
          fetchCalls.push({ url: 'https://redirect.example/elsewhere', init });
          return p.success();
        };
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.ok(['unavailable', 'upstream', 'contract'].includes(error.kind), `kind ${error.kind}`);
        assertNativeMessage(p, error.message);
      });
    });

    describe('success', () => {
      it('returns the formatted answer with citations and sources, and details with model, queries and usage', async () => {
        const mounted = mount(p);
        respond = () => p.success();
        const result = await mounted.run({ query: 'latest node?' });
        assertNativeRequest(p);
        assert.deepEqual(result.content, [{ type: 'text', text: p.expectedText }]);
        const { durationMs, ...details } = result.details;
        assert.equal(typeof durationMs, 'number');
        assert.deepEqual(details, p.expectedDetails);
        assert.deepEqual(mounted.state.notifications, []);
      });

      it('truncates an answer over 16 KiB as on the OpenAI route', async () => {
        const answer = 'a'.repeat(16 * 1024 + 100);
        const mounted = mount(p);
        respond = () => p.answerOnly(answer);
        const result = await mounted.run({ query: 'q' });
        assertNativeRequest(p);
        assert.equal(result.content[0].text, boundedAnswer(answer));
        assert.equal(Buffer.byteLength(result.content[0].text, 'utf8'), 16 * 1024);
      });
    });

    describe('failures', () => {
      for (const status of [401, 403]) {
        it(`maps HTTP ${status} to a loud auth error that names the provider and webSearch.provider`, async () => {
          const mounted = mount(p);
          respond = () => jsonResponse(status, p.errorBody(status));
          const error = await rejection(mounted.run({ query: 'q' }));
          assertNativeRequest(p);
          assert.equal(error.kind, 'auth');
          assertNativeMessage(p, error.message);
          assert.match(error.message, /webSearch\.provider/);
          assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
        });
      }

      it('maps HTTP 429 to a quota error', async () => {
        const mounted = mount(p);
        respond = () => jsonResponse(429, p.errorBody(429));
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'quota');
        assertNativeMessage(p, error.message);
      });

      it('maps HTTP 500 to an unavailable error without notifying', async () => {
        const mounted = mount(p);
        respond = () => jsonResponse(500, p.errorBody(500));
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'unavailable');
        assertNativeMessage(p, error.message);
        assert.deepEqual(mounted.state.notifications, []);
      });

      it('maps a malformed stream to a contract error without the ChatGPT-preview remedy', async () => {
        const mounted = mount(p);
        respond = () => rawSse(p.route === 'google' ? 'data: {not json\r\n\r\n' : 'event: message_start\ndata: {not json\n\n');
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'contract');
        assertNativeMessage(p, error.message);
        assert.doesNotMatch(error.message, /preview/i);
      });

      it('maps a JSON null event in an otherwise valid stream to a contract error naming the provider', async () => {
        const mounted = mount(p);
        const nullEvent = p.route === 'google' ? 'data: null\r\n\r\n' : 'event: message_start\ndata: null\n\n';
        respond = async () => rawSse(nullEvent + (await p.success().text()));
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'contract');
        assertNativeMessage(p, error.message);
      });

      it('maps a response without a body to a contract error', async () => {
        const mounted = mount(p);
        respond = () => new Response(null, { status: 200 });
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'contract');
        assertNativeMessage(p, error.message);
      });

      it(`maps a provider-reported failure in the stream to ${p.providerFailure.kinds.join(' or ')}`, async () => {
        const mounted = mount(p);
        respond = p.providerFailure.response;
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.ok(p.providerFailure.kinds.includes(error.kind), `kind ${error.kind}`);
        assertNativeMessage(p, error.message);
        assert.match(error.message, p.providerFailure.detail);
      });

      it('maps a network failure to an unavailable error naming the provider', async () => {
        const mounted = mount(p);
        respond = () => {
          throw new TypeError('fetch failed');
        };
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'unavailable');
        assertNativeMessage(p, error.message);
      });

      it('maps the webSearch.timeoutSeconds deadline to a timeout error', async () => {
        const mounted = mount(p, { settings: { webSearch: { timeoutSeconds: 0.1 } } });
        respond = hang;
        const error = await rejection(mounted.run({ query: 'q' }));
        assertNativeRequest(p);
        assert.equal(error.kind, 'timeout');
        assert.doesNotMatch(error.message, /ChatGPT/);
        assert.doesNotMatch(error.message, /webSearch\.effort/, 'effort applies only to the OpenAI route');
      });

      it('maps cancellation to an aborted error without notifying', async () => {
        const mounted = mount(p);
        const controller = new AbortController();
        respond = (init) => {
          const pending = hang(init);
          controller.abort();
          return pending;
        };
        const error = await rejection(mounted.run({ query: 'q' }, controller.signal));
        assertNativeRequest(p);
        assert.equal(error.kind, 'aborted');
        assert.deepEqual(mounted.state.notifications, []);
      });
    });
  });
}

describe('WebSearch native route: anthropic specifics', () => {
  const p = providers[0];

  it('passes normalized allowed_domains on the web_search tool', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    await mounted.run({ query: 'q', allowed_domains: ['https://Docs.Python.org/3/', 'nodejs.org'] });
    const tool = bodyOf(assertNativeRequest(p)).tools[0];
    assert.deepEqual(tool, {
      type: 'web_search_20250305',
      name: 'web_search',
      max_uses: 5,
      allowed_domains: ['docs.python.org', 'nodejs.org'],
    });
  });

  it('passes normalized blocked_domains on the web_search tool', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    await mounted.run({ query: 'q', blocked_domains: ['Example.COM'] });
    const tool = bodyOf(assertNativeRequest(p)).tools[0];
    assert.deepEqual(tool.blocked_domains, ['example.com']);
    assert.equal(tool.allowed_domains, undefined);
  });

  it('does not double /v1 when the base URL already ends in /v1', async () => {
    const mounted = mount(p, {
      auth: { auth: { apiKey: p.apiKey, baseUrl: 'https://gateway.example/anthropic/v1' }, source: 'stored credential' },
    });
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    assertNativeRequest(p, 'https://gateway.example/anthropic/v1/messages');
  });

  it('uses https://api.anthropic.com when neither the credential nor the model has a base URL', async () => {
    const mounted = mount(p);
    delete mounted.ctx.model.baseUrl;
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    assertNativeRequest(p, 'https://api.anthropic.com/v1/messages');
  });

  it('maps a web_search_tool_result_error with no answer to an upstream or unavailable error carrying the code', async () => {
    const mounted = mount(p);
    respond = () =>
      namedSse([
        anthropicMessageStart(p.model.id),
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srvtoolu_01', name: 'web_search', input: { query: QUERY } },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: {
            type: 'web_search_tool_result',
            tool_use_id: 'srvtoolu_01',
            content: { type: 'web_search_tool_result_error', error_code: 'unavailable' },
          },
        },
        { type: 'content_block_stop', index: 1 },
        ...anthropicStop,
      ]);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.ok(['upstream', 'unavailable'].includes(error.kind), `kind ${error.kind}`);
    assertNativeMessage(p, error.message);
    assert.match(error.message, /unavailable/);
  });

  it('maps an error event after partial output to an error, not a partial answer', async () => {
    const mounted = mount(p);
    respond = () =>
      namedSse([
        anthropicMessageStart(p.model.id),
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial' } },
        { type: 'error', error: { type: 'api_error', message: 'Internal server error' } },
      ]);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.ok(['unavailable', 'upstream'].includes(error.kind), `kind ${error.kind}`);
    assertNativeMessage(p, error.message);
  });

  it('maps a content_block_start with a null content_block to a contract error', async () => {
    const mounted = mount(p);
    const [start, ...rest] = anthropicAnswerEvents(p.model.id, true);
    respond = () => namedSse([start, { type: 'content_block_start', index: 9, content_block: null }, ...rest]);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'contract');
    assertNativeMessage(p, error.message);
  });

  for (const stopReason of ['max_tokens', 'pause_turn']) {
    it(`maps a ${stopReason} stop_reason after answer text to an upstream error naming the stop reason`, async () => {
      const mounted = mount(p);
      respond = () =>
        namedSse([
          anthropicMessageStart(p.model.id),
          ...anthropicTextBlock(0, 'Truncated answer'),
          { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 20 } },
          { type: 'message_stop' },
        ]);
      const error = await rejection(mounted.run({ query: 'q' }));
      assertNativeRequest(p);
      assert.equal(error.kind, 'upstream');
      assertNativeMessage(p, error.message);
      assert.match(error.message, new RegExp(stopReason));
    });
  }

  it('maps a stream that ends before message_stop to a contract error', async () => {
    const mounted = mount(p);
    respond = () => namedSse([anthropicMessageStart(p.model.id), ...anthropicTextBlock(0, 'cut off')]);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'contract');
    assertNativeMessage(p, error.message);
  });
});

describe('WebSearch native route: deepseek specifics', () => {
  const p = providers[1];

  it('uses https://api.deepseek.com/anthropic when neither the credential nor the model has a base URL', async () => {
    const mounted = mount(p);
    delete mounted.ctx.model.baseUrl;
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    assertNativeRequest(p, 'https://api.deepseek.com/anthropic/v1/messages');
  });
});

describe('WebSearch native route: google specifics', () => {
  const p = google;

  it('uses the Gemini API default base URL when neither the credential nor the model has one', async () => {
    const mounted = mount(p);
    delete mounted.ctx.model.baseUrl;
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    assertNativeRequest(p);
  });

  it('skips thought parts and joins the answer across chunks', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    const result = await mounted.run({ query: 'q' });
    assertNativeRequest(p);
    assert.doesNotMatch(result.content[0].text, /Planning the search/);
    assert.match(result.content[0].text, /^Node 26 is the latest\.\nSecond line\./);
  });

  it('maps a stream that ends after answer text without any finishReason to a contract error', async () => {
    const mounted = mount(p);
    respond = () =>
      dataSse(
        googleAnswerChunks(p.model.id).map((chunk) => ({
          ...chunk,
          candidates: chunk.candidates.map(({ finishReason: _finishReason, ...candidate }: Record<string, unknown>) => candidate),
        })),
      );
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'contract');
    assertNativeMessage(p, error.message);
  });

  it('maps a MAX_TOKENS finishReason after answer text to an upstream error', async () => {
    const mounted = mount(p);
    const chunks = googleAnswerChunks(p.model.id) as Record<string, any>[];
    chunks[2].candidates[0].finishReason = 'MAX_TOKENS';
    respond = () => dataSse(chunks);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'upstream');
    assertNativeMessage(p, error.message);
  });

  it('maps candidates that are not an array to a contract error', async () => {
    const mounted = mount(p);
    respond = () =>
      dataSse([
        { candidates: { content: { parts: [{ text: 'Odd shape.' }], role: 'model' } }, modelVersion: p.model.id },
        ...googleAnswerChunks(p.model.id),
      ]);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'contract');
    assertNativeMessage(p, error.message);
  });

  it('maps groundingChunks that are not an array to a contract error', async () => {
    const mounted = mount(p);
    const chunks = googleAnswerChunks(p.model.id) as Record<string, any>[];
    chunks[2].candidates[0].groundingMetadata.groundingChunks = { web: { uri: NODE_URL, title: 'nodejs.org' } };
    respond = () => dataSse(chunks);
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'contract');
    assertNativeMessage(p, error.message);
  });

  it('maps an error body with a 400 status and no ErrorInfo to an error that names Google', async () => {
    const mounted = mount(p);
    respond = () =>
      jsonResponse(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } });
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.ok(['upstream', 'config', 'auth', 'contract'].includes(error.kind), `kind ${error.kind}`);
    assertNativeMessage(p, error.message);
  });

  it('maps HTTP 400 with an API_KEY_INVALID ErrorInfo to a loud auth error that names Google Gemini and webSearch.provider', async () => {
    const mounted = mount(p);
    respond = () =>
      jsonResponse(400, {
        error: {
          code: 400,
          message: 'API key not valid. Please pass a valid API key.',
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'API_KEY_INVALID',
              domain: 'googleapis.com',
              metadata: { service: 'generativelanguage.googleapis.com' },
            },
            {
              '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
              locale: 'en-US',
              message: 'API key not valid. Please pass a valid API key.',
            },
          ],
        },
      });
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'auth');
    assert.match(error.message, /Google Gemini/);
    assert.match(error.message, /webSearch\.provider/);
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  });

  it('keeps HTTP 400 with an ErrorInfo reason other than API_KEY_INVALID an upstream error', async () => {
    const mounted = mount(p);
    respond = () =>
      jsonResponse(400, {
        error: {
          code: 400,
          message: 'Invalid JSON payload received.',
          status: 'INVALID_ARGUMENT',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_REQUEST', domain: 'googleapis.com' }],
        },
      });
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'upstream');
    assertNativeMessage(p, error.message);
  });
});

describe('WebSearch native route: xai specifics', () => {
  const p = xai;

  it('uses https://api.x.ai/v1 when neither the credential nor the model has a base URL', async () => {
    const mounted = mount(p);
    delete mounted.ctx.model.baseUrl;
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    assertNativeRequest(p);
  });

  it('sends allowed_domains as native filters', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    await mounted.run({ query: 'q', allowed_domains: ['https://Docs.Python.org/3/', 'nodejs.org'] });
    const body = bodyOf(assertNativeRequest(p));
    assert.deepEqual(body.tools, [{ type: 'web_search', filters: { allowed_domains: ['docs.python.org', 'nodejs.org'] } }]);
  });

  it('sends blocked_domains as native excluded_domains filters', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    await mounted.run({ query: 'q', blocked_domains: ['example.com'] });
    const body = bodyOf(assertNativeRequest(p));
    assert.deepEqual(body.tools, [{ type: 'web_search', filters: { excluded_domains: ['example.com'] } }]);
  });

  it('reports the model named by response.completed when it differs from the requested model id', async () => {
    const mounted = mount(p);
    respond = () => {
      const events = xaiAnswerEvents('grok-4-0709') as Record<string, any>[];
      events[0] = { type: 'response.created', response: { model: p.model.id } };
      return namedSse(events as { type: string }[]);
    };
    const result = await mounted.run({ query: 'q' });
    assertNativeRequest(p);
    assert.equal(result.details.model, 'grok-4-0709');
  });

  it('reports the model named by response.created when response.completed names none', async () => {
    const mounted = mount(p);
    respond = () => {
      const events = xaiAnswerEvents('grok-4-0709') as Record<string, any>[];
      delete events[events.length - 1].response.model;
      return namedSse(events as { type: string }[]);
    };
    const result = await mounted.run({ query: 'q' });
    assertNativeRequest(p);
    assert.equal(result.details.model, 'grok-4-0709');
  });

  it('sends no include, reasoning or instructions fields', async () => {
    const mounted = mount(p);
    respond = () => p.success();
    await mounted.run({ query: 'q' });
    const body = bodyOf(assertNativeRequest(p));
    assert.equal('include' in body, false);
    assert.equal('reasoning' in body, false);
    assert.equal('instructions' in body, false);
  });

  it('maps HTTP 400 for an incorrect API key to a loud auth error that names xAI and webSearch.provider', async () => {
    const mounted = mount(p);
    respond = () =>
      jsonResponse(400, {
        code: 'invalid-argument',
        error: 'Incorrect API key provided. You can obtain an API key from https://console.x.ai.',
      });
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'auth');
    assert.match(error.message, /xAI/);
    assert.match(error.message, /webSearch\.provider/);
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  });

  it('keeps HTTP 400 for another invalid argument an upstream error', async () => {
    const mounted = mount(p);
    respond = () => jsonResponse(400, { code: 'invalid-argument', error: 'Model grok-x does not exist' });
    const error = await rejection(mounted.run({ query: 'q' }));
    assertNativeRequest(p);
    assert.equal(error.kind, 'upstream');
    assertNativeMessage(p, error.message);
  });
});
