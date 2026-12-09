import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';
import { keepEventLoopAlive } from './helpers/keep-alive.ts';

registerPiStubs();
keepEventLoopAlive();
const { default: webSearchExtension } = await import('../extensions/web-search/index.ts');
const { WebSearchError } = await import('../extensions/web-search/errors.ts');

type Notify = [message: string, level: string];
type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown>; usage?: unknown };
type Tool = {
  execute(
    toolCallId: string,
    params: { query: string },
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ): Promise<ToolResult>;
};
type Command = { handler(args: string, ctx: unknown): Promise<void> };
type Auth = { auth: { apiKey?: string; baseUrl?: string }; source?: string } | undefined;
type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Model = { provider: string; api: string; id: string; baseUrl?: string; cost?: Rates };
/** The parts of a Pi 1.8.0 `Provider` that identify who issues its OAuth credential. */
type Provider = { id: string; name: string; baseUrl?: string; auth: { oauth?: Record<string, unknown>; apiKey?: unknown } };
type FetchCall = { url: string; init: RequestInit; authorization: string | null; apiKeyHeader: string | null };

const ANTHROPIC_RATES: Rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const OTHER_RATES: Rates = { input: 900, output: 900, cacheRead: 900, cacheWrite: 900 };
const ANTHROPIC: Model = { provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet-4-5', cost: ANTHROPIC_RATES };
const DEEPSEEK: Model = { provider: 'deepseek', api: 'anthropic-messages', id: 'deepseek-chat' };
const GOOGLE: Model = { provider: 'google', api: 'google-generative-ai', id: 'gemini-2.5-flash' };
const XAI: Model = { provider: 'xai', api: 'openai-responses', id: 'grok-4' };

const ANTHROPIC_KEY = 'sk-ant-api03-snapshot-key-0123456789';
const NATIVE_AUTH: Record<string, Auth> = {
  anthropic: { auth: { apiKey: ANTHROPIC_KEY }, source: 'ANTHROPIC_API_KEY' },
  deepseek: { auth: { apiKey: 'sk-deepseek-snapshot-key' }, source: 'stored credential' },
  google: { auth: { apiKey: 'AIza-google-snapshot-key' }, source: 'stored credential' },
  xai: { auth: { apiKey: 'xai-snapshot-key-0123' }, source: 'stored credential' },
};
const OPENAI_API_KEY_AUTH: Auth = { auth: { apiKey: 'sk-proj-openai-key-0123' }, source: 'OPENAI_API_KEY' };

/**
 * Pi 1.8.0's built-in OpenAI provider: `openaiProvider()` in pi-ai `dist/providers/openai.js` registers its ChatGPT
 * OAuth through `lazyOAuth`, which keeps `name`, `isSubscription` and `loginLabel` (pi-ai `dist/auth/helpers.js`).
 */
const CHATGPT_PROVIDER: Provider = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  auth: {
    apiKey: {},
    oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true, loginLabel: 'Sign in with ChatGPT' },
  },
};
/** A models.json `oauth: "radius"` provider under the `openai` ID (pi-coding-agent `dist/core/model-runtime.js` configureRadiusProviders). */
const RADIUS_AS_OPENAI: Provider = { id: 'openai', name: 'openai', auth: { apiKey: {}, oauth: { name: 'openai' } } };
/** The same, with a configured display name that copies the ChatGPT one. */
const RADIUS_NAMED_LIKE_CHATGPT: Provider = {
  id: 'openai',
  name: 'OpenAI (ChatGPT subscription)',
  auth: { apiKey: {}, oauth: { name: 'OpenAI (ChatGPT subscription)' } },
};
/** An extension's `registerProvider('openai', { oauth })`, adapted by pi-coding-agent `dist/core/provider-composer.js` adaptOAuth. */
const EXTENSION_OAUTH_AS_OPENAI: Provider = {
  id: 'openai',
  name: 'OpenAI',
  auth: { oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true } },
};

function sseText(events: object[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
}

function openAiEvents(answer: string): object[] {
  return [
    { type: 'response.created', response: {} },
    {
      type: 'response.output_item.done',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] },
    },
    { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1000, output_tokens: 2000 } } },
  ];
}

const anthropicEvents = [
  { type: 'message_start', message: { usage: { input_tokens: 1000 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Native answer.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2000 } },
  { type: 'message_stop' },
];

const googleChunks = [
  {
    candidates: [{ content: { role: 'model', parts: [{ text: 'Native answer.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  },
];

function successFor(url: string): Response {
  if (url.includes(':streamGenerateContent')) return new Response(sseText(googleChunks), { status: 200 });
  if (url.endsWith('/messages')) return new Response(sseText(anthropicEvents), { status: 200 });
  return new Response(sseText(openAiEvents('OpenAI answer.')), { status: 200 });
}

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[];
let respond: (call: FetchCall) => Response | Promise<Response>;

beforeEach(() => {
  fetchCalls = [];
  respond = (call) => successFor(call.url);
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    // Real Fetch headers, so the recorded values are the ones that go on the wire.
    const headers = new Headers(init?.headers);
    const call = {
      url: String(url),
      init: init ?? {},
      authorization: headers.get('authorization'),
      apiKeyHeader: headers.get('x-api-key'),
    };
    fetchCalls.push(call);
    if (init?.signal?.aborted) throw init.signal.reason;
    return respond(call);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

interface MountOptions {
  model?: Model;
  auth?: Record<string, Auth>;
  /** The registry's `getProvider`; absent means Pi's built-in `openai` provider, `null` leaves the method off the registry. */
  providers?: Record<string, Provider | undefined> | null;
  getAuth?: (provider: string) => Promise<Auth>;
}

function mount(options: MountOptions = {}) {
  const state = {
    model: options.model as Model | undefined,
    auth: { openai: OPENAI_API_KEY_AUTH, ...NATIVE_AUTH, ...options.auth } as Record<string, Auth>,
    notifications: [] as Notify[],
    lookups: [] as string[],
  };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool; command: Command }>();
  const { pi } = fakePi({
    getSettings: () => rawSettings({}),
    getActiveTools: () => ['read', 'WebSearch'],
    setActiveTools: () => {},
    ...registered.members,
    registerTool(definition) {
      tools.push(registered.tool(definition));
    },
  });
  webSearchExtension(pi);
  const modelRegistry: Record<string, unknown> = {
    getProviderAuth: async (provider: string): Promise<Auth> => {
      state.lookups.push(provider);
      return options.getAuth ? options.getAuth(provider) : state.auth[provider];
    },
    find: (provider: string, id: string) =>
      provider === 'openai'
        ? undefined
        : { cost: provider === state.model?.provider && id === state.model.id ? state.model.cost : undefined },
  };
  if (options.providers !== null) {
    const providers = options.providers ?? { openai: CHATGPT_PROVIDER };
    modelRegistry.getProvider = (provider: string) => providers[provider];
  }
  const ctx = {
    // Pi's extension context reads the active model through a live getter.
    get model() {
      return state.model;
    },
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry,
  };
  const command = registered.commands.get('websearch');
  assert.ok(command, '/websearch was not registered');
  assert.equal(tools.length, 1);
  const run = (signal?: AbortSignal) => tools[0].execute('call-1', { query: 'q' }, signal, undefined, ctx);
  return { state, ctx, run, command };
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

function errorText(error: InstanceType<typeof WebSearchError>): string {
  return `${error.message}\n${error.detail}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// ---- S4-1. One route snapshot across the credential lookup ----

describe('WebSearch native route snapshot across a pending credential lookup', () => {
  const switches: { label: string; model: Model }[] = [
    { label: 'a Google model with its own host', model: { ...GOOGLE, baseUrl: 'https://gemini-proxy.example/v1beta', cost: OTHER_RATES } },
    { label: 'a Google model on the default host', model: { ...GOOGLE, cost: OTHER_RATES } },
    {
      label: 'another Anthropic model behind a proxy',
      model: { ...ANTHROPIC, id: 'claude-other', baseUrl: 'https://other-proxy.example', cost: OTHER_RATES },
    },
    {
      label: 'an OpenAI model',
      model: { provider: 'openai', api: 'openai-responses', id: 'gpt-5', baseUrl: 'https://api.openai.com/v1', cost: OTHER_RATES },
    },
    { label: 'no model', model: undefined as unknown as Model },
  ];

  async function baselineUsage(): Promise<unknown> {
    const result = await mount({ model: ANTHROPIC }).run();
    fetchCalls = [];
    return result.usage;
  }

  for (const { label, model } of switches) {
    it(`keeps credential, endpoint, model and rates paired when the session switches to ${label} during the lookup`, async () => {
      const expectedUsage = await baselineUsage();
      const gate = deferred<void>();
      const mounted = mount({
        model: ANTHROPIC,
        getAuth: async (provider) => {
          await gate.promise;
          return mounted.state.auth[provider];
        },
      });
      const pending = mounted.run().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(mounted.state.lookups, ['anthropic']);
      mounted.state.model = model;
      gate.resolve();
      const outcome = await pending;

      for (const call of fetchCalls) {
        if (call.apiKeyHeader === ANTHROPIC_KEY || call.authorization?.includes(ANTHROPIC_KEY)) {
          assert.equal(new URL(call.url).origin, 'https://api.anthropic.com', `the Anthropic key went to ${call.url}`);
        }
      }
      if ('error' in outcome) {
        // Failing closed is allowed; sending anywhere is not.
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
        return;
      }
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, 'https://api.anthropic.com/v1/messages');
      assert.equal(fetchCalls[0].apiKeyHeader, ANTHROPIC_KEY);
      assert.equal(JSON.parse(String(fetchCalls[0].init.body)).model, ANTHROPIC.id);
      assert.deepEqual(outcome.value.usage, expectedUsage, 'the usage is priced with the rates of another model');
    });
  }
});

describe('WebSearch reads the active model once per search', () => {
  it('reads the live model getter once and takes every route field from that read', async () => {
    const mounted = mount({ model: ANTHROPIC });
    let reads = 0;
    // A later read returns another model, as a session switch between two reads would.
    Object.defineProperty(mounted.ctx, 'model', {
      get: () => (++reads === 1 ? ANTHROPIC : { ...GOOGLE, baseUrl: 'https://elsewhere.example/v1beta', cost: OTHER_RATES }),
    });
    await mounted.run().catch(() => undefined);
    assert.equal(reads, 1, `the search read ctx.model ${reads} times`);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(fetchCalls[0].apiKeyHeader, ANTHROPIC_KEY);
    assert.equal(JSON.parse(String(fetchCalls[0].init.body)).model, ANTHROPIC.id);
  });
});

// ---- S4-2. OAuth provenance on the OpenAI route ----

describe('WebSearch OpenAI route sends an unidentified credential only from OpenAI ChatGPT', () => {
  const TOKEN = 'gateway-issued-oauth-access-token-0123456789';
  /** The sources Pi 1.8.0 emits for an API key (`test/web-search-pi-credential-sources.test.ts` pins them). */
  const API_KEY_SOURCES = ['OPENAI_API_KEY', 'stored credential', 'configured API key'];
  // Each provider points at OpenAI's endpoint, so the endpoint check (web-search-openai-destination.test.ts) passes
  // and the source gate alone decides.
  const atOpenAi = (provider: Provider): Provider => ({ ...provider, baseUrl: 'https://api.openai.com/v1' });
  const providerCases: { label: string; providers: Record<string, Provider | undefined> }[] = [
    { label: 'a Radius gateway configured under openai', providers: { openai: atOpenAi(RADIUS_AS_OPENAI) } },
    { label: 'a Radius gateway under openai named like ChatGPT', providers: { openai: atOpenAi(RADIUS_NAMED_LIKE_CHATGPT) } },
    { label: 'an extension OAuth registered under openai', providers: { openai: atOpenAi(EXTENSION_OAUTH_AS_OPENAI) } },
  ];
  const sourceCases: { label: string; source?: string }[] = [
    { label: 'OAuth', source: 'OAuth' },
    { label: 'a lowercase oauth', source: 'oauth' },
    { label: 'an unknown source', source: 'Pi renamed this label' },
    { label: 'no source', source: undefined },
    { label: 'an API-key source in another case', source: 'openai_api_key' },
  ];

  const messages: string[] = [];
  for (const { label: sourceLabel, source } of sourceCases) {
    for (const { label, providers } of providerCases) {
      it(`refuses a credential with ${sourceLabel} from ${label} without a request`, async () => {
        const mounted = mount({ auth: { openai: { auth: { apiKey: TOKEN }, source } }, providers });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0, `the credential was sent to ${fetchCalls[0]?.url}`);
        assert.equal(error.kind, 'auth');
        assert.ok(!errorText(error).includes(TOKEN), 'the error carries the credential');
        assert.ok(error.message.includes('/login'), `the error has no remedy: ${error.message}`);
        messages.push(error.message);
        // The message is fixed: it does not depend on the source or on what the registry reports.
        assert.equal(new Set(messages).size, 1, `messages differ: ${JSON.stringify([...new Set(messages)])}`);
      });
    }
  }

  it('refuses a non-OpenAI OAuth on /websearch test without a request', async () => {
    const mounted = mount({ auth: { openai: { auth: { apiKey: TOKEN }, source: 'OAuth' } }, providers: { openai: RADIUS_AS_OPENAI } });
    await mounted.command.handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 0, `the credential was sent to ${fetchCalls[0]?.url}`);
    assert.ok(mounted.state.notifications.length > 0);
    for (const [message] of mounted.state.notifications) assert.ok(!message.includes(TOKEN));
  });

  // Companions: the gate must not refuse what Pi positively identifies.
  for (const source of ['OAuth', 'oauth', 'Pi renamed this label', undefined]) {
    it(`sends a credential with source ${JSON.stringify(source)} of the built-in ChatGPT login to OpenAI`, async () => {
      const mounted = mount({ auth: { openai: { auth: { apiKey: TOKEN }, source } }, providers: { openai: CHATGPT_PROVIDER } });
      await mounted.run();
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/responses');
      assert.equal(fetchCalls[0].authorization, `Bearer ${TOKEN}`);
    });
  }

  for (const source of API_KEY_SOURCES) {
    for (const { label, providers } of providerCases) {
      it(`sends an API key with source ${source} from ${label}`, async () => {
        const mounted = mount({ auth: { openai: { auth: { apiKey: TOKEN }, source } }, providers });
        await mounted.run();
        assert.equal(fetchCalls.length, 1);
        assert.equal(fetchCalls[0].authorization, `Bearer ${TOKEN}`);
      });
    }
  }
});

// ---- S4-3. Endpoint assembly from the parsed base URL ----

describe('WebSearch derives the endpoint from the parsed base URL', () => {
  const cases: { label: string; model: Model; baseUrl: string; on: 'model' | 'credential'; url: string }[] = [
    {
      label: 'DeepSeek model base with host v1',
      model: DEEPSEEK,
      baseUrl: 'https://v1',
      on: 'model',
      url: 'https://v1/anthropic/v1/messages',
    },
    {
      label: 'DeepSeek credential base with host v1',
      model: DEEPSEEK,
      baseUrl: 'https://v1',
      on: 'credential',
      url: 'https://v1/anthropic/v1/messages',
    },
    {
      label: 'DeepSeek base with host v1 and a slash',
      model: DEEPSEEK,
      baseUrl: 'https://v1/',
      on: 'model',
      url: 'https://v1/anthropic/v1/messages',
    },
    {
      label: 'DeepSeek base with host v1 and path /v1',
      model: DEEPSEEK,
      baseUrl: 'https://v1/v1',
      on: 'model',
      url: 'https://v1/anthropic/v1/messages',
    },
    {
      label: 'DeepSeek base with host v1 and a port',
      model: DEEPSEEK,
      baseUrl: 'https://v1:8443',
      on: 'model',
      url: 'https://v1:8443/anthropic/v1/messages',
    },
    { label: 'Anthropic base with host v1', model: ANTHROPIC, baseUrl: 'https://v1', on: 'model', url: 'https://v1/v1/messages' },
  ];

  for (const c of cases) {
    it(`sends to ${c.url} for a ${c.label}`, async () => {
      const auth = NATIVE_AUTH[c.model.provider];
      const mounted =
        c.on === 'model'
          ? mount({ model: { ...c.model, baseUrl: c.baseUrl } })
          : mount({ model: c.model, auth: { [c.model.provider]: { ...auth, auth: { ...auth?.auth, baseUrl: c.baseUrl } } } });
      await mounted.run().catch(() => undefined);
      assert.equal(fetchCalls.length, 1, 'expected one request');
      assert.equal(
        new URL(fetchCalls[0].url).origin,
        new URL(c.baseUrl).origin,
        `the request left the validated origin: ${fetchCalls[0].url}`,
      );
      assert.equal(fetchCalls[0].url, c.url);
    });
  }

  const AMBIGUOUS = [
    'https://proxy.example/v1?tenant=a',
    'https://proxy.example/v1?',
    'https://proxy.example/v1#frag',
    'https://proxy.example/v1#',
    'https://proxy.example?x=/v1',
  ];
  const routes: { name: string; model?: Model; provider: string }[] = [
    { name: 'openai', provider: 'openai' },
    { name: 'anthropic', model: ANTHROPIC, provider: 'anthropic' },
    { name: 'deepseek', model: DEEPSEEK, provider: 'deepseek' },
    { name: 'google', model: GOOGLE, provider: 'google' },
    { name: 'xai', model: XAI, provider: 'xai' },
  ];
  for (const route of routes) {
    for (const baseUrl of AMBIGUOUS) {
      it(`rejects base URL ${baseUrl} on the ${route.name} route without a request`, async () => {
        const auth = route.provider === 'openai' ? OPENAI_API_KEY_AUTH : NATIVE_AUTH[route.provider];
        const mounted = mount({ model: route.model, auth: { [route.provider]: { ...auth, auth: { ...auth?.auth, baseUrl } } } });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
        assert.equal(error.kind, 'config');
        assert.match(error.message, /baseUrl/);
        assert.ok(!error.message.includes('proxy.example'), 'the error quotes the base URL');
      });
    }
  }
});

// ---- S4-4. The redacted OpenAI key is the one sent ----

describe('WebSearch redacts the OpenAI key as sent', () => {
  const KEY = 'sk-proj-whitespace-key-0123456789';
  const variants: [label: string, configured: string][] = [
    ['a trailing space', `${KEY} `],
    ['a leading space', ` ${KEY}`],
    ['a trailing tab', `${KEY}\t`],
    ['a trailing newline', `${KEY}\n`],
    ['a trailing CRLF', `${KEY}\r\n`],
    ['spaces on both sides', `  ${KEY}  `],
  ];

  function sentKey(call: FetchCall): string {
    assert.ok(call.authorization?.startsWith('Bearer '), `unexpected authorization header ${JSON.stringify(call.authorization)}`);
    return String(call.authorization).slice('Bearer '.length);
  }

  for (const [label, configured] of variants) {
    const auth: Auth = { auth: { apiKey: configured }, source: 'OPENAI_API_KEY' };

    it(`sends the key normalized, or not at all, when the configured key has ${label}`, async () => {
      await mount({ auth: { openai: auth } })
        .run()
        .catch(() => undefined);
      for (const call of fetchCalls) assert.equal(sentKey(call), KEY);
    });

    it(`redacts an echo of the sent key from an error when the configured key has ${label}`, async () => {
      respond = (call) =>
        new Response(
          JSON.stringify({ error: { type: 'invalid_request_error', message: `Incorrect API key provided: ${sentKey(call)}.` } }),
          {
            status: 401,
            headers: { 'content-type': 'application/json' },
          },
        );
      const error = await rejection(mount({ auth: { openai: auth } }).run());
      assert.ok(!errorText(error).includes(KEY), `the error carries the sent key: ${error.message}`);
    });

    it(`redacts an echo of the sent key from a result when the configured key has ${label}`, async () => {
      respond = (call) => new Response(sseText(openAiEvents(`Your key is "${sentKey(call)}".`)), { status: 200 });
      const mounted = mount({ auth: { openai: auth } });
      const outcome = await mounted.run().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      if ('error' in outcome) {
        assert.equal(fetchCalls.length, 0, 'a rejected key must not be sent');
        return;
      }
      const text = `${JSON.stringify(outcome.value.content)}\n${JSON.stringify(outcome.value.details)}`;
      assert.ok(!text.includes(KEY), `the result carries the sent key: ${text.slice(0, 300)}`);
    });

    it(`redacts an echo of the sent key from /websearch test when the configured key has ${label}`, async () => {
      respond = (call) => new Response(sseText(openAiEvents(`Your key is "${sentKey(call)}".`)), { status: 200 });
      const mounted = mount({ auth: { openai: auth } });
      await mounted.command.handler('test', mounted.ctx);
      assert.ok(mounted.state.notifications.length > 0);
      for (const [message] of mounted.state.notifications)
        assert.ok(!message.includes(KEY), `notification carries the sent key: ${message}`);
    });
  }
});

// ---- S4-6. A credential lookup rejection is a fixed, classified error ----

describe('WebSearch classifies a credential lookup rejection', () => {
  const SECRET = 'sk-proj-lookup-secret-0123456789';
  const failures: [label: string, make: () => unknown][] = [
    ['an Error quoting a credential', () => new Error(`\x1b[31mrefresh failed\nkey=${SECRET}`)],
    ['an Error with a long diagnostic', () => new Error(`diagnostic ${'d'.repeat(50_000)} ${SECRET}`)],
    ['a non-Error value', () => `thrown string ${SECRET}`],
    ['a WebSearchError lookalike from the resolver', () => new WebSearchError('timeout', `resolver says ${SECRET}`)],
  ];
  const routes: { name: string; model?: Model; provider: string }[] = [
    { name: 'openai', provider: 'openai' },
    { name: 'anthropic', model: ANTHROPIC, provider: 'anthropic' },
  ];

  function assertFixed(text: string, what: string) {
    assert.ok(!text.includes(SECRET), `${what} carries the resolver's credential: ${JSON.stringify(text.slice(0, 200))}`);
    for (const fragment of ['refresh failed', 'diagnostic', 'thrown string', 'resolver says'])
      assert.ok(!text.includes(fragment), `${what} carries the resolver's text: ${JSON.stringify(text.slice(0, 200))}`);
  }

  for (const route of routes) {
    const messages: string[] = [];
    const notices: string[] = [];
    for (const [label, make] of failures) {
      const failing = (provider: string) => (provider === route.provider ? Promise.reject(make()) : Promise.resolve(NATIVE_AUTH[provider]));

      it(`turns ${label} on the ${route.name} lookup into a fixed auth error`, async () => {
        const mounted = mount({ model: route.model, getAuth: failing });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0);
        assert.equal(error.kind, 'auth');
        assertFixed(errorText(error), 'tool error');
        for (const [message] of mounted.state.notifications) assertFixed(message, 'notification');
        messages.push(error.message);
        assert.equal(new Set(messages).size, 1, `messages differ: ${JSON.stringify([...new Set(messages)])}`);
      });

      it(`reports ${label} on the ${route.name} lookup on /websearch test with the fixed message`, async () => {
        const mounted = mount({ model: route.model, getAuth: failing });
        await mounted.command.handler('test', mounted.ctx);
        assert.equal(mounted.state.notifications.length, 1);
        const [message, level] = mounted.state.notifications[0];
        assert.equal(level, 'error');
        assertFixed(message, '/websearch test');
        assert.match(message, /^WebSearch failed \(auth\): /);
        notices.push(message);
        assert.equal(new Set(notices).size, 1, `notifications differ: ${JSON.stringify([...new Set(notices)])}`);
      });
    }
  }

  it('keeps a cancellation during the lookup an aborted error', async () => {
    const mounted = mount({ getAuth: () => new Promise(() => {}) });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const error = await rejection(mounted.run(controller.signal));
    assert.equal(error.kind, 'aborted');
  });
});
