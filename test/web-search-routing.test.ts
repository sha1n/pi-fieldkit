import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';

registerPiStubs();
const { default: webSearchExtension } = await import('../extensions/web-search/index.ts');
const { WebSearchError } = await import('../extensions/web-search/errors.ts');
const { DEFAULT_CONFIG } = await import('../extensions/web-search/config.ts');

type Notify = [message: string, level: string];
type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };
type Params = { query: string; allowed_domains?: string[]; blocked_domains?: string[] };
type Tool = {
  description: string;
  execute(
    toolCallId: string,
    params: Params,
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ): Promise<ToolResult>;
};
type Command = { handler(args: string, ctx: unknown): Promise<void> };
type Auth = { auth: { apiKey?: string; baseUrl?: string }; source?: string } | undefined;
type Model = { provider: string; api: string; id: string; baseUrl?: string };
type FetchCall = { url: string; init: RequestInit };

const OPENAI_URL = 'https://api.openai.com/v1/responses';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEEPSEEK_URL = 'https://api.deepseek.com/anthropic/v1/messages';
const XAI_URL = 'https://api.x.ai/v1/responses';
const googleUrl = (id: string) => `https://generativelanguage.googleapis.com/v1beta/models/${id}:streamGenerateContent?alt=sse`;

const ANTHROPIC: Model = { provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet-4-5' };
const DEEPSEEK: Model = { provider: 'deepseek', api: 'anthropic-messages', id: 'deepseek-chat' };
const GOOGLE: Model = { provider: 'google', api: 'google-generative-ai', id: 'gemini-2.5-flash' };
const XAI: Model = { provider: 'xai', api: 'openai-responses', id: 'grok-4' };

function sse(events: object[], named: boolean): Response {
  const text = events.map((e) => `${named ? `event: ${(e as { type: string }).type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200 });
}

const openAiEvents = [
  { type: 'response.created', response: {} },
  {
    type: 'response.output_item.done',
    item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OpenAI answer.', annotations: [] }] },
  },
  { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 2 } } },
];

const anthropicEvents = [
  { type: 'message_start', message: { usage: { input_tokens: 10 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Native answer.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];

const googleChunks = [
  {
    candidates: [
      {
        content: { role: 'model', parts: [{ text: 'Native answer.' }] },
        finishReason: 'STOP',
        groundingMetadata: { webSearchQueries: ['q'], groundingChunks: [{ web: { uri: 'https://example.com/', title: 'Example' } }] },
      },
    ],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  },
];

function successFor(url: string): Response {
  if (url.includes(':streamGenerateContent')) return sse(googleChunks, false);
  if (url.endsWith('/messages')) return sse(anthropicEvents, true);
  return sse(openAiEvents, true);
}

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[];
let respond: (url: string, init: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  fetchCalls = [];
  respond = (url) => successFor(url);
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), init: init ?? {} });
    if (init?.signal?.aborted) throw init.signal.reason;
    return respond(String(url), init ?? {});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const OPENAI_AUTH: Auth = { auth: { apiKey: 'openai-tok' }, source: 'OAuth' };
/** Pi 1.8.0's built-in openai provider: its OAuth is the ChatGPT login (`test/web-search-pi-credential-sources.test.ts`). */
const CHATGPT_PROVIDER = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  auth: { oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true, loginLabel: 'Sign in with ChatGPT' } },
};

function mount(options: { settings?: unknown; model?: Model; auth?: Record<string, Auth> } = {}) {
  const state = {
    settings: options.settings ?? {},
    activeTools: ['read', 'WebSearch'],
    auth: { openai: OPENAI_AUTH, ...options.auth } as Record<string, Auth>,
    authProviders: [] as string[],
    notifications: [] as Notify[],
  };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool; command: Command }>();
  const { pi } = fakePi({
    getSettings: () => rawSettings(state.settings),
    getActiveTools: () => [...state.activeTools],
    setActiveTools: (names: string[]) => {
      state.activeTools = [...names];
    },
    ...registered.members,
    registerTool(definition) {
      tools.push(registered.tool(definition));
    },
  });
  webSearchExtension(pi);
  const ctx = {
    ...(options.model ? { model: options.model } : {}),
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry: {
      getProviderAuth: async (provider: string): Promise<Auth> => {
        state.authProviders.push(provider);
        return state.auth[provider];
      },
      getProvider: (provider: string) => (provider === 'openai' ? CHATGPT_PROVIDER : undefined),
    },
  };
  const command = registered.commands.get('websearch');
  assert.ok(command, '/websearch was not registered');
  return { state, tool: tools[0], command, ctx };
}

type Mounted = ReturnType<typeof mount>;

function run(mounted: Mounted, params: Params = { query: 'q' }, signal?: AbortSignal): Promise<ToolResult> {
  return mounted.tool.execute('call', params, signal, undefined, mounted.ctx);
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

function body(call: FetchCall): Record<string, any> {
  return JSON.parse(String(call.init.body)) as Record<string, any>;
}

function headers(call: FetchCall): Record<string, string> {
  return Object.fromEntries(new Headers(call.init.headers).entries());
}

function apiKey(key: string, source = 'ANTHROPIC_API_KEY'): Auth {
  return { auth: { apiKey: key }, source };
}

function assertOpenAiRoute(call: FetchCall, model: string = DEFAULT_CONFIG.model): void {
  assert.equal(call.url, OPENAI_URL);
  assert.equal(headers(call).authorization, 'Bearer openai-tok');
  assert.equal(body(call).model, model);
}

describe('webSearch.provider setting', () => {
  for (const provider of ['auto', 'openai']) {
    it(`accepts "${provider}"`, async () => {
      const mounted = mount({ settings: { webSearch: { provider } } });
      const result = await run(mounted);
      assert.equal(fetchCalls.length, 1);
      assert.equal(result.details.model, DEFAULT_CONFIG.model);
    });
  }

  it('defaults to "auto": a session on Anthropic with an API key searches through Anthropic', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
  });

  for (const [label, value] of [
    ['an unknown string', 'anthropic'],
    ['an empty string', ''],
    ['a number', 1],
    ['a boolean', true],
    ['null', null],
    ['an object', {}],
  ] as const) {
    it(`rejects ${label} as a config error`, async () => {
      const mounted = mount({ settings: { webSearch: { provider: value } } });
      const error = await rejection(run(mounted));
      assert.equal(error.kind, 'config');
      assert.match(error.message, /webSearch\.provider must be "auto" or "openai"/);
      assert.equal(fetchCalls.length, 0);
    });
  }

  it('still rejects unknown keys and lists provider among the known settings', async () => {
    const mounted = mount({ settings: { webSearch: { bogus: true } } });
    const error = await rejection(run(mounted));
    assert.equal(error.kind, 'config');
    assert.match(error.message, /Unknown setting webSearch\.bogus\. Known settings: .*provider/);
  });
});

describe('WebSearch route selection', () => {
  const nativeRows: { model: Model; key: Auth; url: string; header: [string, string]; modelIn: 'body' | 'url' }[] = [
    { model: ANTHROPIC, key: apiKey('sk-ant-api-1'), url: ANTHROPIC_URL, header: ['x-api-key', 'sk-ant-api-1'], modelIn: 'body' },
    { model: DEEPSEEK, key: apiKey('ds-key', 'DEEPSEEK_API_KEY'), url: DEEPSEEK_URL, header: ['x-api-key', 'ds-key'], modelIn: 'body' },
    {
      model: GOOGLE,
      key: apiKey('g-key', 'GEMINI_API_KEY'),
      url: googleUrl(GOOGLE.id),
      header: ['x-goog-api-key', 'g-key'],
      modelIn: 'url',
    },
    { model: XAI, key: apiKey('x-key', 'XAI_API_KEY'), url: XAI_URL, header: ['authorization', 'Bearer x-key'], modelIn: 'body' },
  ];

  for (const row of nativeRows) {
    it(`routes a ${row.model.provider} session with an API key to ${row.url}`, async () => {
      const mounted = mount({ model: row.model, auth: { [row.model.provider]: row.key } });
      const result = await run(mounted);
      assert.deepEqual(mounted.state.authProviders, [row.model.provider]);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, row.url);
      assert.equal(headers(fetchCalls[0])[row.header[0]], row.header[1]);
      if (row.modelIn === 'body') assert.equal(body(fetchCalls[0]).model, row.model.id);
      assert.equal(result.details.model, row.model.id);
    });
  }

  const openAiRows: [string, Model | undefined][] = [
    ['no session model', undefined],
    ['openai-codex', { provider: 'openai-codex', api: 'openai-codex-responses', id: 'gpt-5.1-codex' }],
    ['github-copilot', { provider: 'github-copilot', api: 'openai-completions', id: 'claude-sonnet-4.5' }],
    ['google-vertex', { provider: 'google-vertex', api: 'google-vertex', id: 'gemini-2.5-pro' }],
    ['a custom provider', { provider: 'my-proxy', api: 'openai-completions', id: 'local-model' }],
    ['anthropic on a non-messages api', { provider: 'anthropic', api: 'openai-completions', id: 'claude-x' }],
    ['google on a non-generative-ai api', { provider: 'google', api: 'openai-completions', id: 'gemini-x' }],
    ['xai on a non-responses api', { provider: 'xai', api: 'openai-completions', id: 'grok-x' }],
  ];

  for (const [label, model] of openAiRows) {
    it(`routes ${label} to OpenAI with the openai credential only`, async () => {
      const mounted = mount({
        model,
        auth: model ? { [model.provider]: apiKey('native-key', 'ENV') } : {},
        settings: { webSearch: { model: 'm-openai' } },
      });
      const result = await run(mounted);
      assert.deepEqual(mounted.state.authProviders, ['openai']);
      assert.equal(fetchCalls.length, 1);
      assertOpenAiRoute(fetchCalls[0], 'm-openai');
      assert.equal(result.details.model, 'm-openai');
    });
  }

  it('routes an openai session with an API key to OpenAI with webSearch.model', async () => {
    const mounted = mount({
      model: { provider: 'openai', api: 'openai-responses', id: 'gpt-5' },
      auth: { openai: { auth: { apiKey: 'openai-tok' }, source: 'OPENAI_API_KEY' } },
      settings: { webSearch: { model: 'm-openai' } },
    });
    const result = await run(mounted);
    assert.deepEqual(mounted.state.authProviders, ['openai']);
    assertOpenAiRoute(fetchCalls[0], 'm-openai');
    assert.equal(result.details.model, 'm-openai');
  });
});

describe('WebSearch native credential gating', () => {
  const cases: [string, Model, Auth][] = [
    ['an OAuth credential', XAI, { auth: { apiKey: 'x-key' }, source: 'OAuth' }],
    ['a missing apiKey', GOOGLE, { auth: {}, source: 'GEMINI_API_KEY' }],
    ['an empty apiKey', DEEPSEEK, { auth: { apiKey: '' }, source: 'DEEPSEEK_API_KEY' }],
    ['an undefined lookup result', ANTHROPIC, undefined],
    ['an anthropic OAuth token key (sk-ant-oat)', ANTHROPIC, apiKey('sk-ant-oat01-abc', 'stored')],
    ['an anthropic ANTHROPIC_OAUTH_TOKEN source', ANTHROPIC, apiKey('sk-ant-api-1', 'ANTHROPIC_OAUTH_TOKEN')],
    ['an anthropic ANTHROPIC_AUTH_TOKEN source', ANTHROPIC, apiKey('sk-ant-api-1', 'ANTHROPIC_AUTH_TOKEN')],
    ['an anthropic OAuth token key (sk-ant-oat)', DEEPSEEK, apiKey('sk-ant-oat01-abc', 'DEEPSEEK_API_KEY')],
    ['an anthropic OAuth token key (sk-ant-oat)', GOOGLE, apiKey('sk-ant-oat01-abc', 'GEMINI_API_KEY')],
    ['an anthropic OAuth token key (sk-ant-oat)', XAI, apiKey('sk-ant-oat01-abc', 'XAI_API_KEY')],
  ];

  for (const [label, model, auth] of cases) {
    it(`falls back to the OpenAI route for ${model.provider} with ${label}`, async () => {
      const mounted = mount({ model, auth: { [model.provider]: auth } });
      await run(mounted);
      assert.deepEqual(mounted.state.authProviders, [model.provider, 'openai']);
      assert.equal(fetchCalls.length, 1);
      assertOpenAiRoute(fetchCalls[0]);
    });
  }

  it('falls back to the OpenAI route for an anthropic OAuth token key (sk-ant-oat) with surrounding whitespace', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('  sk-ant-oat01-abc  ', 'stored') } });
    await run(mounted);
    assert.ok(!fetchCalls.some((call) => call.url === ANTHROPIC_URL), 'fetched the Anthropic endpoint');
    assert.equal(fetchCalls.length, 1);
    assertOpenAiRoute(fetchCalls[0]);
  });

  it('sends a native API key with surrounding whitespace trimmed in its header', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('  sk-ant-api03-x  ') } });
    await run(mounted);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
    assert.equal(headers(fetchCalls[0])['x-api-key'], 'sk-ant-api03-x');
  });

  it('forces the OpenAI route with webSearch.provider "openai" even with a valid Anthropic API key', async () => {
    const mounted = mount({
      model: ANTHROPIC,
      auth: { anthropic: apiKey('sk-ant-api-1') },
      settings: { webSearch: { provider: 'openai' } },
    });
    await run(mounted);
    assert.deepEqual(mounted.state.authProviders, ['openai']);
    assert.equal(fetchCalls.length, 1);
    assertOpenAiRoute(fetchCalls[0]);
  });
});

describe('WebSearch OpenAI route Anthropic OAuth token refusal', () => {
  const OAT = 'sk-ant-oat01-secret-token';
  const OPENAI_SESSION: Model = { provider: 'openai', api: 'openai-responses', id: 'gpt-5' };

  function assertRefused(mounted: Mounted, error: InstanceType<typeof WebSearchError>): void {
    assert.equal(error.kind, 'config');
    assert.match(error.message, /Anthropic OAuth token/i);
    assert.match(error.message, /OpenAI/);
    assert.match(error.message, /\/login|OPENAI_API_KEY/);
    assert.ok(!error.message.includes('sk-ant-oat01'), `message echoes the token: ${error.message}`);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  }

  const routes: [string, { model?: Model; settings?: unknown; auth?: Record<string, Auth> }][] = [
    ['a session on the openai provider', { model: OPENAI_SESSION }],
    ['no session model', {}],
    ['a non-native provider fallback', { model: { provider: 'my-proxy', api: 'openai-completions', id: 'local-model' } }],
    ['an anthropic OAuth session falling back', { model: ANTHROPIC, auth: { anthropic: apiKey(OAT, 'stored') } }],
    [
      'webSearch.provider "openai"',
      { model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') }, settings: { webSearch: { provider: 'openai' } } },
    ],
  ];

  for (const [label, options] of routes) {
    it(`refuses an sk-ant-oat OpenAI credential as a loud config error before fetching for ${label}`, async () => {
      const mounted = mount({ ...options, auth: { ...options.auth, openai: apiKey(OAT, 'OPENAI_API_KEY') } });
      assertRefused(mounted, await rejection(run(mounted)));
    });
  }

  it('refuses an sk-ant-oat OpenAI credential with surrounding whitespace', async () => {
    const mounted = mount({ model: OPENAI_SESSION, auth: { openai: apiKey(`  ${OAT}\n`, 'OPENAI_API_KEY') } });
    assertRefused(mounted, await rejection(run(mounted)));
  });

  it('reports the refusal as an error on /websearch test without fetching', async () => {
    const mounted = mount({ model: OPENAI_SESSION, auth: { openai: apiKey(OAT, 'OPENAI_API_KEY') } });
    await mounted.command.handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 0);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'error');
    assert.match(message, /Anthropic OAuth token/i);
    assert.match(message, /\/login|OPENAI_API_KEY/);
    assert.ok(!message.includes('sk-ant-oat01'), `message echoes the token: ${message}`);
  });

  it('does not refuse an OpenAI credential that contains sk-ant-oat but does not start with it', async () => {
    const mounted = mount({ model: OPENAI_SESSION, auth: { openai: apiKey('sk-proj-sk-ant-oat01', 'OPENAI_API_KEY') } });
    await run(mounted);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, OPENAI_URL);
    assert.equal(headers(fetchCalls[0]).authorization, 'Bearer sk-proj-sk-ant-oat01');
  });
});

describe('WebSearch domain filters and routes', () => {
  for (const model of [GOOGLE, DEEPSEEK]) {
    for (const filter of ['allowed_domains', 'blocked_domains'] as const) {
      it(`uses the ${model.provider} route without filters and the OpenAI route with ${filter}`, async () => {
        const mounted = mount({ model, auth: { [model.provider]: apiKey('native-key-0123', 'ENV') } });
        await run(mounted);
        await run(mounted, { query: 'q', [filter]: ['nodejs.org'] });
        assert.equal(fetchCalls.length, 2);
        assert.notEqual(fetchCalls[0].url, OPENAI_URL);
        assertOpenAiRoute(fetchCalls[1]);
        assert.deepEqual(body(fetchCalls[1]).tools[0].filters, { [filter]: ['nodejs.org'] });
      });
    }
  }

  const five = ['a.com', 'b.com', 'c.com', 'd.com', 'e.com'];

  it('passes up to five allowed domains to xAI as native filters', async () => {
    const mounted = mount({ model: XAI, auth: { xai: apiKey('x-key', 'XAI_API_KEY') } });
    await run(mounted, { query: 'q', allowed_domains: five });
    assert.equal(fetchCalls[0].url, XAI_URL);
    assert.deepEqual(body(fetchCalls[0]).tools[0].filters, { allowed_domains: five });
  });

  it('passes up to five blocked domains to xAI as excluded_domains', async () => {
    const mounted = mount({ model: XAI, auth: { xai: apiKey('x-key', 'XAI_API_KEY') } });
    await run(mounted, { query: 'q', blocked_domains: ['example.com'] });
    assert.equal(fetchCalls[0].url, XAI_URL);
    assert.deepEqual(body(fetchCalls[0]).tools[0].filters, { excluded_domains: ['example.com'] });
  });

  for (const filter of ['allowed_domains', 'blocked_domains'] as const) {
    it(`uses the OpenAI route for xAI with more than five ${filter}`, async () => {
      const mounted = mount({ model: XAI, auth: { xai: apiKey('x-key', 'XAI_API_KEY') } });
      await run(mounted, { query: 'q', [filter]: five });
      await run(mounted, { query: 'q', [filter]: [...five, 'f.com'] });
      assert.equal(fetchCalls[0].url, XAI_URL);
      assertOpenAiRoute(fetchCalls[1]);
    });
  }

  it('keeps the Anthropic route with domain filters and sends them on the tool', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await run(mounted, { query: 'q', allowed_domains: ['nodejs.org'] });
    await run(mounted, { query: 'q', blocked_domains: ['example.com'] });
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
    assert.deepEqual(body(fetchCalls[0]).tools[0].allowed_domains, ['nodejs.org']);
    assert.equal(fetchCalls[1].url, ANTHROPIC_URL);
    assert.deepEqual(body(fetchCalls[1]).tools[0].blocked_domains, ['example.com']);
  });

  it('keeps setting both filters an input error on a native route', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    const error = await rejection(run(mounted, { query: 'q', allowed_domains: ['a.com'], blocked_domains: ['b.com'] }));
    assert.equal(error.kind, 'input');
    assert.equal(fetchCalls.length, 0);
  });
});

describe('WebSearch native failures', () => {
  it('reports an Anthropic HTTP 500 as a WebSearchError without retrying on OpenAI', async () => {
    respond = () => new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'boom' } }), { status: 500 });
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    const error = await rejection(run(mounted));
    assert.equal(error.kind, 'unavailable');
    assert.match(error.message, /Anthropic/);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
    assert.ok(!mounted.state.authProviders.includes('openai'), `looked up ${mounted.state.authProviders.join(', ')}`);
  });
});

describe('WebSearch native credential lookup deadline', () => {
  const authDelayMs = 600;

  function slowNativeAuth(mounted: Mounted) {
    mounted.ctx.modelRegistry.getProviderAuth = async (provider: string) => {
      mounted.state.authProviders.push(provider);
      if (provider !== 'openai') await new Promise((resolve) => setTimeout(resolve, authDelayMs));
      return mounted.state.auth[provider];
    };
  }

  it('counts a slow native credential lookup against the configured timeout', async () => {
    const mounted = mount({
      model: ANTHROPIC,
      auth: { anthropic: apiKey('sk-ant-api-1') },
      settings: { webSearch: { timeoutSeconds: 0.1 } },
    });
    slowNativeAuth(mounted);
    const started = Date.now();
    const error = await rejection(run(mounted));
    const elapsed = Date.now() - started;
    assert.equal(error.kind, 'timeout');
    assert.ok(elapsed < authDelayMs - 100, `took ${elapsed}ms; the deadline must include the native credential lookup`);
    assert.equal(fetchCalls.length, 0);
  });

  it('honours cancellation while the native credential lookup is pending', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    slowNativeAuth(mounted);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const started = Date.now();
    const error = await rejection(run(mounted, { query: 'q' }, controller.signal));
    const elapsed = Date.now() - started;
    assert.equal(error.kind, 'aborted');
    assert.ok(elapsed < authDelayMs - 100, `took ${elapsed}ms; cancellation must not wait for the native credential lookup`);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, []);
  });
});

describe('WebSearch native base URL', () => {
  it('prefers the credential baseUrl, stripping trailing slashes and not doubling /v1', async () => {
    const mounted = mount({
      model: { ...ANTHROPIC, baseUrl: 'https://model.example' },
      auth: { anthropic: { auth: { apiKey: 'sk-ant-api-1', baseUrl: 'https://auth.example/v1/' }, source: 'ANTHROPIC_API_KEY' } },
    });
    await run(mounted);
    assert.equal(fetchCalls[0].url, 'https://auth.example/v1/messages');
  });

  it('falls back to the session model baseUrl', async () => {
    const mounted = mount({ model: { ...ANTHROPIC, baseUrl: 'https://model.example/' }, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, 'https://model.example/v1/messages');
  });

  it('removes a trailing /v1 from a DeepSeek base before appending /anthropic/v1/messages', async () => {
    const mounted = mount({ model: { ...DEEPSEEK, baseUrl: 'https://ds.example/v1' }, auth: { deepseek: apiKey('ds-key', 'ENV') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, 'https://ds.example/anthropic/v1/messages');
  });

  it('appends the model path to a Google base', async () => {
    const mounted = mount({ model: { ...GOOGLE, baseUrl: 'https://g.example/v1beta/' }, auth: { google: apiKey('g-key', 'ENV') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, `https://g.example/v1beta/models/${GOOGLE.id}:streamGenerateContent?alt=sse`);
  });

  it('appends /responses to an xAI base', async () => {
    const mounted = mount({ model: { ...XAI, baseUrl: 'https://x.example/v1' }, auth: { xai: apiKey('x-key', 'ENV') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, 'https://x.example/v1/responses');
  });

  it('uses the default base when neither the credential nor the model has one', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await run(mounted);
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
  });
});

describe('/websearch with routes', () => {
  it('reports provider auto and the native route in status', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await mounted.command.handler('status', mounted.ctx);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.match(message, /provider: auto\b/);
    assert.ok(message.includes(`route: anthropic (${ANTHROPIC.id})`), message);
  });

  it('reports the OpenAI route with webSearch.model in status when no native route applies', async () => {
    const mounted = mount({ settings: { webSearch: { model: 'm1' } } });
    await mounted.command.handler('status', mounted.ctx);
    const [[message]] = mounted.state.notifications;
    assert.match(message, /provider: auto\b/);
    assert.ok(message.includes('route: openai (m1)'), message);
  });

  it('reports provider openai and the OpenAI route in status when forced', async () => {
    const mounted = mount({
      model: ANTHROPIC,
      auth: { anthropic: apiKey('sk-ant-api-1') },
      settings: { webSearch: { provider: 'openai', model: 'm1' } },
    });
    await mounted.command.handler('status', mounted.ctx);
    const [[message]] = mounted.state.notifications;
    assert.match(message, /provider: openai\b/);
    assert.ok(message.includes('route: openai (m1)'), message);
  });

  it('runs the smoke search through the native route on test', async () => {
    const mounted = mount({ model: ANTHROPIC, auth: { anthropic: apiKey('sk-ant-api-1') } });
    await mounted.command.handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, ANTHROPIC_URL);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.match(message, new RegExp(`^WebSearch works: ${ANTHROPIC.id}, `));
  });

  it('reports the model xAI answered with on test, not the requested model id', async () => {
    const mounted = mount({ model: XAI, auth: { xai: apiKey('x-key', 'XAI_API_KEY') } });
    respond = () =>
      sse(
        [
          { type: 'response.created', response: { model: 'grok-4-0709' } },
          ...openAiEvents.slice(1, 2),
          {
            type: 'response.completed',
            response: { model: 'grok-4-0709', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 2 } },
          },
        ],
        true,
      );
    await mounted.command.handler('test', mounted.ctx);
    assert.equal(fetchCalls[0].url, XAI_URL);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.match(message, /^WebSearch works: grok-4-0709, /);
  });
});

describe('WebSearch tool description', () => {
  it('is route-neutral', () => {
    const { tool } = mount();
    assert.doesNotMatch(tool.description, /OpenAI|ChatGPT/);
  });
});

describe('WebSearch bounded progress and validated domain filters', () => {
  const PROGRESS_QUERY_CHARS = 200;

  async function progress(query: string): Promise<string> {
    const mounted = mount();
    const updates: { content: { text: string }[] }[] = [];
    await mounted.tool
      .execute('call', { query }, undefined, (u) => updates.push(u as { content: { text: string }[] }), mounted.ctx)
      .catch(() => undefined);
    assert.equal(updates.length, 1);
    return updates[0].content[0].text;
  }

  it('shows a query of the cap in full in the progress update', async () => {
    const query = 'q'.repeat(PROGRESS_QUERY_CHARS);
    assert.equal(await progress(query), `Searching: ${query}`);
  });

  it('cuts a query one past the cap to one line ending in an ellipsis in the progress update', async () => {
    assert.equal(await progress('q'.repeat(PROGRESS_QUERY_CHARS + 1)), `Searching: ${'q'.repeat(PROGRESS_QUERY_CHARS - 1)}…`);
  });

  it('makes a query with control sequences one line without control characters in the progress update', async () => {
    const query = '\u001b[31mred\u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007\u009b2J\u007f\r\nnext\u0085line';
    assert.equal(await progress(query), 'Searching: [31mred]8;;https://evil.examplelink]8;;2J nextline');
  });

  it('bounds a MiB query in the progress update', async () => {
    const text = await progress('\u001b[2J\n'.repeat(512 * 1024) + 'x'.repeat(1024 * 1024));
    assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f]/);
    assert.ok(text.length <= 'Searching: '.length + PROGRESS_QUERY_CHARS, `progress is ${text.length} characters`);
  });

  const routes: [string, Model | undefined, Record<string, Auth>, (call: FetchCall) => unknown][] = [
    ['OpenAI', undefined, {}, (call) => body(call).tools[0].filters.allowed_domains],
    ['Anthropic', ANTHROPIC, { anthropic: apiKey('sk-ant-api-1') }, (call) => body(call).tools[0].allowed_domains],
    ['xAI', XAI, { xai: apiKey('x-key-0123', 'XAI_API_KEY') }, (call) => body(call).tools[0].filters.allowed_domains],
    [
      'Google (OpenAI route)',
      GOOGLE,
      { google: apiKey('g-key-0123', 'GEMINI_API_KEY') },
      (call) => body(call).tools[0].filters.allowed_domains,
    ],
    [
      'DeepSeek (OpenAI route)',
      DEEPSEEK,
      { deepseek: apiKey('d-key-0123', 'DEEPSEEK_API_KEY') },
      (call) => body(call).tools[0].filters.allowed_domains,
    ],
  ];

  for (const [name, model, auth, filters] of routes) {
    it(`sends the ${name} request the validated ASCII hostname`, async () => {
      const mounted = mount({ ...(model ? { model } : {}), auth });
      await run(mounted, { query: 'q', allowed_domains: ['HTTPS://Bücher.Example./docs', 'nodejs\u3002org'] });
      assert.equal(fetchCalls.length, 1);
      assert.deepEqual(filters(fetchCalls[0]), ['xn--bcher-kva.example', 'nodejs.org']);
    });

    it(`rejects a filter that is not a hostname on the ${name} route before any lookup or request`, async () => {
      const mounted = mount({ ...(model ? { model } : {}), auth });
      for (const entry of ['user@example.com', 'example.com:443', 'https://example.com/?q', '*.example.com', '[::1]']) {
        const error = await rejection(run(mounted, { query: 'q', blocked_domains: [entry] }));
        assert.equal(error.kind, 'input');
        assert.equal(error.message, 'WebSearch failed (input): blocked_domains[0] is not a domain name such as example.com.');
      }
      assert.equal(fetchCalls.length, 0);
      assert.deepEqual(mounted.state.authProviders, []);
    });
  }
});
