import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';
import { keepEventLoopAlive } from './helpers/keep-alive.ts';

registerPiStubs();
keepEventLoopAlive();
const { default: webSearchExtension } = await import('../extensions/web-search/index.ts');
const { WebSearchError } = await import('../extensions/web-search/errors.ts');
// Namespace imports: a constant the contract adds is read as a property, so its absence fails an assertion, not the load.
const errorsModule: Record<string, unknown> = await import('../extensions/web-search/errors.ts');
const httpModule: Record<string, unknown> = await import('../extensions/web-search/http.ts');
const configModule = await import('../extensions/web-search/config.ts');
const formatModule: Record<string, unknown> = await import('../extensions/web-search/format.ts');
const { readConfig } = configModule;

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

const MiB = 1024 * 1024;

const ANTHROPIC: Model = { provider: 'anthropic', api: 'anthropic-messages', id: 'claude-sonnet-4-5' };
const DEEPSEEK: Model = { provider: 'deepseek', api: 'anthropic-messages', id: 'deepseek-chat' };
const GOOGLE: Model = { provider: 'google', api: 'google-generative-ai', id: 'gemini-2.5-flash' };
const XAI: Model = { provider: 'xai', api: 'openai-responses', id: 'grok-4' };

const NATIVE_AUTH: Record<string, Auth> = {
  anthropic: { auth: { apiKey: 'sk-ant-api03-key' }, source: 'ANTHROPIC_API_KEY' },
  deepseek: { auth: { apiKey: 'sk-deepseek-key' }, source: 'stored credential' },
  google: { auth: { apiKey: 'AIza-google-key' }, source: 'stored credential' },
  xai: { auth: { apiKey: 'xai-key' }, source: 'stored credential' },
};
const OPENAI_AUTH: Auth = { auth: { apiKey: 'openai-tok' }, source: 'OAuth' };
/** Pi 1.8.0's built-in openai provider: its OAuth is the ChatGPT login (`test/web-search-pi-credential-sources.test.ts`). */
const CHATGPT_PROVIDER = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  auth: { oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true, loginLabel: 'Sign in with ChatGPT' } },
};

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

function sseText(events: object[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
}

function successFor(url: string): Response {
  if (url.includes(':streamGenerateContent')) return new Response(sseText(googleChunks), { status: 200 });
  if (url.endsWith('/messages')) return new Response(sseText(anthropicEvents), { status: 200 });
  return new Response(sseText(openAiEvents), { status: 200 });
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

function mount(options: { settings?: unknown; model?: Model; auth?: Record<string, Auth> } = {}) {
  const state = {
    settings: options.settings ?? {},
    auth: { openai: OPENAI_AUTH, ...NATIVE_AUTH, ...options.auth } as Record<string, Auth>,
    notifications: [] as Notify[],
  };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool; command: Command }>();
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
    ...(options.model ? { model: { ...options.model } } : {}),
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry: {
      getProviderAuth: async (provider: string): Promise<Auth> => state.auth[provider],
      getProvider: (provider: string) => (provider === 'openai' ? CHATGPT_PROVIDER : undefined),
    },
  };
  const command = registered.commands.get('websearch');
  assert.ok(command, '/websearch was not registered');
  assert.equal(tools.length, 1);
  const run = (query = 'q') => tools[0].execute('call-1', { query }, undefined, undefined, ctx);
  return { state, ctx, run, command, tool: tools[0] };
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

// ---- 1. Notifications and errors that carry remote text ----

const FILLER = 'x';
const REMOTE_TEXT = `first line\nsecond \x1b[31mred\x1b[0m C1:\x9b2J ${FILLER.repeat(10_000)}`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** The native routes' remedy for auth and config errors (`USE_OPENAI_HINT` in http.ts). */
const USE_OPENAI_HINT = 'Set webSearch.provider to "openai" in settings.json to search through OpenAI instead.';

function numberExport(name: string): number {
  const value = errorsModule[name];
  assert.equal(typeof value, 'number', `errors.ts must export ${name}`);
  return value as number;
}

function turnOffHint(): string {
  const hint = errorsModule.TURN_OFF_HINT;
  assert.equal(typeof hint, 'string', 'errors.ts must export TURN_OFF_HINT');
  return hint as string;
}

function longestFillerRun(text: string): number {
  return Math.max(0, ...[...text.matchAll(new RegExp(`${FILLER}+`, 'g'))].map((m) => m[0].length));
}

/** Remote-derived text appears as one line, cut to `MAX_REMOTE_DETAIL_CHARS`, and the remedies follow it in full. */
function assertBoundedRemoteDetail(text: string, remedies: string[], what: string) {
  // The value itself is asserted by its export test; the fallback lets this check report the behaviour on its own.
  const exported = errorsModule.MAX_REMOTE_DETAIL_CHARS;
  const maxDetail = typeof exported === 'number' ? exported : 200;
  assert.ok(!text.includes('\x1b') && !text.includes('\x9b'), `${what} carries remote control characters`);
  assert.ok(!text.includes('first line\n'), `${what} carries a remote newline`);
  for (const remedy of remedies) assert.ok(text.includes(remedy), `${what} lost its remedy ${JSON.stringify(remedy)}`);
  const run = longestFillerRun(text);
  assert.ok(run <= maxDetail, `${what} carries ${run} consecutive characters of the remote text`);
}

function assertSafeNotifications(notifications: Notify[], remedies: string[] = [], remoteDetail = true) {
  assert.ok(notifications.length > 0, 'expected a notification');
  for (const [message] of notifications) {
    assert.doesNotMatch(message, CONTROL, `notification has a control character or newline: ${JSON.stringify(message.slice(0, 120))}`);
    assert.equal(message, message.trim());
    assert.ok(message.length <= numberExport('MAX_NOTIFY_CHARS'), `notification is ${message.length} characters long`);
    if (remoteDetail) assertBoundedRemoteDetail(message, remedies, 'notification');
  }
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { type: 'authentication_error', code: 'invalid', message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('WebSearch notifications and errors from remote text', () => {
  it('exports MAX_REMOTE_DETAIL_CHARS from errors.ts as 200', () => {
    assert.equal(errorsModule.MAX_REMOTE_DETAIL_CHARS, 200);
  });

  it('exports MAX_NOTIFY_CHARS from errors.ts as 1000', () => {
    assert.equal(errorsModule.MAX_NOTIFY_CHARS, 1000);
  });

  const httpCases: { name: string; model?: Model; status: number; remedies: () => string[] }[] = [
    { name: 'OpenAI auth', status: 401, remedies: () => ['Run /login and choose OpenAI', turnOffHint()] },
    { name: 'OpenAI contract', status: 418, remedies: () => [turnOffHint()] },
    { name: 'anthropic auth', model: ANTHROPIC, status: 401, remedies: () => [USE_OPENAI_HINT] },
    { name: 'anthropic contract', model: ANTHROPIC, status: 418, remedies: () => [USE_OPENAI_HINT, turnOffHint()] },
    { name: 'google auth', model: GOOGLE, status: 401, remedies: () => [USE_OPENAI_HINT] },
    { name: 'xai auth', model: XAI, status: 401, remedies: () => [USE_OPENAI_HINT] },
  ];

  for (const c of httpCases) {
    it(`bounds a ${c.name} HTTP error body in the notification and keeps the remedy`, async () => {
      respond = () => jsonError(c.status, REMOTE_TEXT);
      const mounted = mount(c.model ? { model: c.model } : {});
      await rejection(mounted.run());
      assertSafeNotifications(mounted.state.notifications, c.remedies());
    });

    it(`bounds a ${c.name} HTTP error body in the model-facing error and keeps the remedy`, async () => {
      respond = () => jsonError(c.status, REMOTE_TEXT);
      const mounted = mount(c.model ? { model: c.model } : {});
      const error = await rejection(mounted.run());
      assertBoundedRemoteDetail(error.message, c.remedies(), 'tool error');
    });
  }

  it('bounds an OpenAI stream error message from /websearch test', async () => {
    respond = () => new Response(sseText([{ type: 'error', code: 'server_error', message: REMOTE_TEXT }]), { status: 200 });
    const mounted = mount();
    await mounted.command.handler('test', mounted.ctx);
    assertSafeNotifications(mounted.state.notifications);
  });

  it('bounds an OpenAI stream error message in the model-facing error', async () => {
    respond = () => new Response(sseText([{ type: 'error', code: 'server_error', message: REMOTE_TEXT }]), { status: 200 });
    const error = await rejection(mount().run());
    assertBoundedRemoteDetail(error.message, [], 'tool error');
  });

  it('bounds a native stream error message from /websearch test', async () => {
    respond = () => new Response(sseText([{ type: 'error', error: { type: 'overloaded_error', message: REMOTE_TEXT } }]), { status: 200 });
    const mounted = mount({ model: ANTHROPIC });
    await mounted.command.handler('test', mounted.ctx);
    assertSafeNotifications(mounted.state.notifications);
  });

  it('bounds a native stream error message in the model-facing error', async () => {
    respond = () => new Response(sseText([{ type: 'error', error: { type: 'overloaded_error', message: REMOTE_TEXT } }]), { status: 200 });
    const error = await rejection(mount({ model: ANTHROPIC }).run());
    assertBoundedRemoteDetail(error.message, [], 'tool error');
  });

  it('notifies the answer of a successful /websearch test as one bounded line', async () => {
    const answer = REMOTE_TEXT.replaceAll('\n', ' ');
    respond = () =>
      new Response(
        sseText([
          openAiEvents[0],
          {
            type: 'response.output_item.done',
            item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] },
          },
          openAiEvents[2],
        ]),
        { status: 200 },
      );
    const mounted = mount();
    await mounted.command.handler('test', mounted.ctx);
    assert.match(mounted.state.notifications[0]?.[0] ?? '', /^WebSearch works/);
    assertSafeNotifications(mounted.state.notifications, [], false);
  });
});

// ---- 2. Aggregate response cap ----

function responseCap(): number {
  const value = httpModule.MAX_RESPONSE_BYTES;
  return typeof value === 'number' ? value : 8 * MiB;
}

const CHUNK_BYTES = 64 * 1024;

/**
 * A stream of small valid events of `filler` shape totalling more than the cap, then a complete answer, so that
 * without the cap the search succeeds.
 */
function oversizedStream(filler: (pad: string) => object, finish: object[]) {
  const pad = 'p'.repeat(1000);
  const event = new TextEncoder().encode(sseText([filler(pad)]));
  const perChunk = Math.floor(CHUNK_BYTES / event.length);
  const chunk = new Uint8Array(perChunk * event.length);
  for (let i = 0; i < perChunk; i++) chunk.set(event, i * event.length);
  const tail = new TextEncoder().encode(sseText(finish));
  const fillerBytes = responseCap() + 4 * MiB;
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= fillerBytes) {
        controller.enqueue(tail);
        controller.close();
        return;
      }
      state.pulled += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { state, response: new Response(body, { status: 200 }) };
}

const capRoutes: { name: string; model?: Model; filler: (pad: string) => object; finish: object[] }[] = [
  { name: 'openai', filler: (pad) => ({ type: 'response.in_progress', pad }), finish: openAiEvents },
  { name: 'anthropic', model: ANTHROPIC, filler: (pad) => ({ type: 'ping', pad }), finish: anthropicEvents },
  { name: 'deepseek', model: DEEPSEEK, filler: (pad) => ({ type: 'ping', pad }), finish: anthropicEvents },
  { name: 'google', model: GOOGLE, filler: (pad) => ({ pad }), finish: googleChunks },
  { name: 'xai', model: XAI, filler: (pad) => ({ type: 'response.in_progress', pad }), finish: openAiEvents },
];

describe('WebSearch aggregate response cap', () => {
  it('exports MAX_RESPONSE_BYTES from http.ts as 8 MiB', () => {
    assert.equal(httpModule.MAX_RESPONSE_BYTES, 8 * MiB);
  });

  for (const route of capRoutes) {
    it(`stops reading a ${route.name} stream past MAX_RESPONSE_BYTES and releases the body`, async () => {
      const stream = oversizedStream(route.filler, route.finish);
      respond = () => stream.response;
      const mounted = mount(route.model ? { model: route.model } : {});
      const error = await rejection(mounted.run());
      const cap = responseCap();
      assert.match(error.message, new RegExp(`${cap} bytes|${cap / MiB} MiB`), `message does not name the cap: ${error.message}`);
      assert.ok(stream.state.pulled <= cap + 2 * CHUNK_BYTES, `read ${stream.state.pulled} bytes past the ${cap}-byte cap`);
      assert.equal(stream.state.cancelled, true, 'the body was not cancelled');
    });
  }

  it('keeps rejecting a single event larger than MAX_EVENT_BYTES', async () => {
    respond = () => new Response(`data: {"type":"ping","pad":"${'p'.repeat(MiB + 16)}"}\n\n`, { status: 200 });
    const mounted = mount();
    const error = await rejection(mounted.run());
    assert.match(error.message, /larger than 1 MiB/);
  });
});

// ---- 3. timeoutSeconds upper bound ----

describe('webSearch.timeoutSeconds upper bound', () => {
  it('exports MAX_TIMEOUT_SECONDS from config.ts as 600', () => {
    assert.equal((configModule as Record<string, unknown>).MAX_TIMEOUT_SECONDS, 600);
  });

  it('accepts 600 seconds', () => {
    assert.equal(readConfig({ webSearch: { timeoutSeconds: 600 } }).timeoutSeconds, 600);
  });

  for (const value of [600.5, 601, 86_400, Number.MAX_SAFE_INTEGER]) {
    it(`rejects ${value} seconds like any other invalid value`, () => {
      assert.throws(
        () => readConfig({ webSearch: { timeoutSeconds: value } }),
        (error: unknown) =>
          error instanceof WebSearchError && error.kind === 'config' && /Setting webSearch\.timeoutSeconds must be/.test(error.message),
      );
    });
  }
});

// ---- 4. Redirects ----

describe('WebSearch credential requests refuse redirects', () => {
  for (const model of [undefined, ANTHROPIC, DEEPSEEK, GOOGLE, XAI]) {
    it(`passes redirect: 'error' on the ${model?.provider ?? 'openai'} route`, async () => {
      const mounted = mount(model ? { model } : {});
      await mounted.run();
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].init.redirect, 'error');
    });
  }
});

// ---- 5. Provider baseUrl scheme ----

const REJECTED_BASE_URLS = [
  'http://proxy.example/v1',
  'http://127.0.0.1.evil.example/v1',
  'http://10.0.0.1/v1',
  'ftp://proxy.example/v1',
  'file:///etc/passwd',
  'ws://proxy.example/v1',
  'not a url',
];
const ACCEPTED_BASE_URLS = [
  'https://proxy.example/v1',
  'http://localhost:8080/v1',
  'http://127.0.0.1:1234/v1',
  'http://127.10.20.30/v1',
  'http://[::1]:9000/v1',
];

const baseUrlRoutes: { name: string; model?: Model; provider: string }[] = [
  { name: 'openai', provider: 'openai' },
  { name: 'anthropic', model: ANTHROPIC, provider: 'anthropic' },
  { name: 'google', model: GOOGLE, provider: 'google' },
  { name: 'xai', model: XAI, provider: 'xai' },
];

function withBaseUrl(provider: string, baseUrl: string): Record<string, Auth> {
  const auth = provider === 'openai' ? OPENAI_AUTH : NATIVE_AUTH[provider];
  return { [provider]: { ...auth, auth: { ...auth?.auth, baseUrl } } };
}

describe('WebSearch provider baseUrl scheme', () => {
  for (const route of baseUrlRoutes) {
    for (const baseUrl of REJECTED_BASE_URLS) {
      it(`rejects credential baseUrl ${baseUrl} on the ${route.name} route without a request`, async () => {
        const mounted = mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
        assert.match(error.message, /baseUrl/);
      });
    }
    // The OpenAI route sends only to OpenAI's endpoint (web-search-openai-destination.test.ts).
    for (const baseUrl of route.name === 'openai' ? [] : ACCEPTED_BASE_URLS) {
      it(`accepts credential baseUrl ${baseUrl} on the ${route.name} route`, async () => {
        const mounted = mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) });
        await mounted.run();
        assert.equal(fetchCalls.length, 1);
        assert.ok(fetchCalls[0].url.startsWith(baseUrl), `${fetchCalls[0].url} is not below ${baseUrl}`);
      });
    }
  }

  for (const model of [ANTHROPIC, GOOGLE, XAI]) {
    it(`rejects a non-loopback http model baseUrl on the ${model.provider} route without a request`, async () => {
      const mounted = mount({ model: { ...model, baseUrl: 'http://proxy.example/v1' } });
      const error = await rejection(mounted.run());
      assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
      assert.match(error.message, /baseUrl/);
    });
  }
});

// ---- 6. Settings keys that name Object.prototype members ----

describe('webSearch settings keys', () => {
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    it(`reports ${key} as an unknown setting`, () => {
      const settings: unknown = JSON.parse(`{"webSearch":{"${key}":1}}`);
      assert.throws(
        () => readConfig(settings),
        (error: unknown) =>
          error instanceof WebSearchError && error.kind === 'config' && error.message.includes(`Unknown setting webSearch.${key}.`),
      );
    });
  }
});

// ---- 7. Credentials echoed by the provider ----

const OPENAI_KEY = 'sk-proj-SECRETopenai7777';
const ANTHROPIC_KEY = 'sk-ant-api03-SECRETanthropic8888';
const GOOGLE_KEY = 'AIzaSECRETgoogle9999';
const SECRET_AUTH: Record<string, Auth> = {
  openai: { auth: { apiKey: OPENAI_KEY }, source: 'OAuth' },
  anthropic: { auth: { apiKey: ANTHROPIC_KEY }, source: 'ANTHROPIC_API_KEY' },
  google: { auth: { apiKey: GOOGLE_KEY }, source: 'stored credential' },
};

type SecretRoute = { name: string; model?: Model; key: string };
const SECRET_ROUTES: SecretRoute[] = [
  { name: 'openai', key: OPENAI_KEY },
  { name: 'anthropic', model: ANTHROPIC, key: ANTHROPIC_KEY },
  { name: 'google', model: GOOGLE, key: GOOGLE_KEY },
];

function errorText(error: InstanceType<typeof WebSearchError>): string {
  return `${error.message}\n${error.detail}\n${JSON.stringify(error)}`;
}

function assertNoKey(text: string, key: string, kept: string[], what: string) {
  assert.ok(!text.includes(key), `${what} carries the credential: ${JSON.stringify(text.slice(0, 300))}`);
  for (const k of kept)
    assert.ok(text.includes(k), `${what} lost the non-secret text ${JSON.stringify(k)}: ${JSON.stringify(text.slice(0, 300))}`);
}

function sseErrorFor(route: SecretRoute, message: string): Response {
  const event =
    route.name === 'openai'
      ? { type: 'error', code: 'server_error', message }
      : route.name === 'google'
        ? { error: { code: 500, status: 'INTERNAL', message } }
        : { type: 'error', error: { type: 'overloaded_error', message } };
  return new Response(sseText([event]), { status: 200 });
}

function echoAnswer(route: SecretRoute, key: string): Response {
  const answer = `answer before ${key} answer after`;
  const title = `title before ${key} title after`;
  if (route.name === 'openai') {
    return new Response(
      sseText([
        openAiEvents[0],
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: answer, annotations: [{ type: 'url_citation', url: 'https://example.com/', title }] }],
          },
        },
        openAiEvents[2],
      ]),
      { status: 200 },
    );
  }
  return new Response(
    sseText([
      {
        candidates: [
          {
            content: { role: 'model', parts: [{ text: answer }] },
            finishReason: 'STOP',
            groundingMetadata: { webSearchQueries: ['q'], groundingChunks: [{ web: { uri: 'https://example.com/', title } }] },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      },
    ]),
    { status: 200 },
  );
}

describe('WebSearch redacts a credential the provider echoes', () => {
  for (const route of SECRET_ROUTES) {
    const opts = () => ({ model: route.model, auth: SECRET_AUTH });

    it(`redacts the ${route.name} credential from an HTTP error body in the tool error and notification`, async () => {
      respond = () => jsonError(401, `bad key ${route.key} end`);
      const mounted = mount(opts());
      const error = await rejection(mounted.run());
      assertNoKey(errorText(error), route.key, ['bad key', 'end'], 'tool error');
      for (const [message] of mounted.state.notifications) assertNoKey(message, route.key, ['bad key'], 'notification');
    });

    it(`redacts the ${route.name} credential from an HTTP error body in /websearch test`, async () => {
      respond = () => jsonError(401, `bad key ${route.key} end`);
      const mounted = mount(opts());
      await mounted.command.handler('test', mounted.ctx);
      assert.ok(mounted.state.notifications.length > 0);
      for (const [message] of mounted.state.notifications) assertNoKey(message, route.key, ['bad key', 'end'], 'notification');
    });

    it(`redacts the ${route.name} credential from a stream error event`, async () => {
      respond = () => sseErrorFor(route, `stream key ${route.key} end`);
      const mounted = mount(opts());
      const error = await rejection(mounted.run());
      assertNoKey(errorText(error), route.key, ['stream key', 'end'], 'tool error');
      const tested = mount(opts());
      await tested.command.handler('test', tested.ctx);
      for (const [message] of tested.state.notifications) assertNoKey(message, route.key, ['stream key'], 'notification');
    });

    if (route.name !== 'anthropic') {
      it(`redacts the ${route.name} credential from a successful answer, sources and citation titles`, async () => {
        respond = () => echoAnswer(route, route.key);
        const result = await mount(opts()).run();
        const text = result.content.map((c) => c.text).join('\n');
        assertNoKey(text, route.key, ['answer before', 'answer after'], 'tool result');
        assertNoKey(JSON.stringify(result.details), route.key, [], 'tool details');
      });

      it(`redacts the ${route.name} credential from a successful /websearch test`, async () => {
        respond = () => echoAnswer(route, route.key);
        const mounted = mount(opts());
        await mounted.command.handler('test', mounted.ctx);
        assert.match(mounted.state.notifications[0]?.[0] ?? '', /^WebSearch works/);
        for (const [message] of mounted.state.notifications) assertNoKey(message, route.key, ['answer before'], 'notification');
      });
    }
  }

  it('redacts the OpenAI credential from a refusal', async () => {
    respond = () =>
      new Response(
        sseText([
          openAiEvents[0],
          {
            type: 'response.output_item.done',
            item: { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: `refused ${OPENAI_KEY} end` }] },
          },
          openAiEvents[2],
        ]),
        { status: 200 },
      );
    const error = await rejection(mount({ auth: SECRET_AUTH }).run());
    assertNoKey(errorText(error), OPENAI_KEY, ['refused', 'end'], 'tool error');
  });
});

// ---- 8. Userinfo in a baseUrl ----

const USERINFO_BASE_URLS = ['http://alice:hunter2@127.0.0.1:8080/v1', 'https://tok3n@api.example/v1'];
const USERINFO_PARTS = ['alice', 'hunter2', 'tok3n'];

describe('WebSearch rejects a baseUrl with userinfo', () => {
  for (const route of baseUrlRoutes.filter((r) => r.name === 'openai' || r.name === 'anthropic')) {
    for (const baseUrl of USERINFO_BASE_URLS) {
      it(`rejects credential baseUrl ${baseUrl} on the ${route.name} route without a request`, async () => {
        const mounted = mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
        for (const part of USERINFO_PARTS) assert.ok(!errorText(error).includes(part), `the error carries ${part}`);
      });
    }
  }
  for (const model of [ANTHROPIC, GOOGLE]) {
    for (const baseUrl of USERINFO_BASE_URLS) {
      it(`rejects model baseUrl ${baseUrl} on the ${model.provider} route without a request`, async () => {
        const mounted = mount({ model: { ...model, baseUrl } });
        const error = await rejection(mounted.run());
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
        for (const part of USERINFO_PARTS) assert.ok(!errorText(error).includes(part), `the error carries ${part}`);
      });
    }
  }
});

// ---- 9. Transport exceptions ----

function transportFailure(key: string): Error {
  return new TypeError(`Headers.append: "Bearer ${key}\n" is an invalid header value.`, {
    cause: new Error(`RAWCAUSE ${key}\nnext`),
  });
}

describe('WebSearch describes a transport exception locally', () => {
  for (const route of SECRET_ROUTES.filter((r) => r.name !== 'google')) {
    const assertLocal = (text: string, what: string) => {
      assert.ok(!text.includes(route.key), `${what} carries the credential: ${JSON.stringify(text)}`);
      assert.ok(
        !text.includes('invalid header value') && !text.includes('RAWCAUSE'),
        `${what} carries the raw exception: ${JSON.stringify(text)}`,
      );
      assert.ok(!text.includes('\n'), `${what} is not one line: ${JSON.stringify(text)}`);
    };

    it(`keeps the ${route.name} credential and raw exception out of the tool error`, async () => {
      respond = () => {
        throw transportFailure(route.key);
      };
      const error = await rejection(mount({ model: route.model, auth: SECRET_AUTH }).run());
      assertLocal(error.message, 'tool error');
      assertLocal(String(error.detail), 'tool error detail');
    });

    it(`keeps the ${route.name} credential and raw exception out of /websearch test`, async () => {
      respond = () => {
        throw transportFailure(route.key);
      };
      const mounted = mount({ model: route.model, auth: SECRET_AUTH });
      await mounted.command.handler('test', mounted.ctx);
      assert.ok(mounted.state.notifications.length > 0);
      for (const [message] of mounted.state.notifications) assertLocal(message, 'notification');
    });
  }
});

// ---- 10. Empty base URLs ----

describe('WebSearch rejects an empty baseUrl', () => {
  for (const baseUrl of ['', '/', '///']) {
    for (const route of baseUrlRoutes) {
      it(`rejects credential baseUrl ${JSON.stringify(baseUrl)} on the ${route.name} route without a request`, async () => {
        const mounted = mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) });
        const error = await rejection(mounted.run());
        assert.equal(error.kind, 'config');
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
      });
    }
    for (const model of [ANTHROPIC, GOOGLE, XAI]) {
      it(`rejects model baseUrl ${JSON.stringify(baseUrl)} on the ${model.provider} route without a request`, async () => {
        const mounted = mount({ model: { ...model, baseUrl } });
        const error = await rejection(mounted.run());
        assert.equal(error.kind, 'config');
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
      });
    }
  }

  for (const route of baseUrlRoutes) {
    it(`uses the default https endpoint without a baseUrl on the ${route.name} route`, async () => {
      await mount({ model: route.model }).run();
      assert.equal(fetchCalls.length, 1);
      assert.ok(fetchCalls[0].url.startsWith('https://'), fetchCalls[0].url);
    });
  }
});

// ---- 11. Loopback by parsed hostname ----

describe('WebSearch loopback check uses the parsed hostname', () => {
  for (const route of baseUrlRoutes.filter((r) => r.name === 'openai' || r.name === 'anthropic')) {
    // The OpenAI route sends only to OpenAI's endpoint (web-search-openai-destination.test.ts).
    const accepted =
      route.name === 'openai' ? [] : ['http://LOCALHOST/', 'http://127.1/', 'http://[0:0:0:0:0:0:0:1]/', 'http://localhost:8080/'];
    for (const baseUrl of accepted) {
      it(`accepts ${baseUrl} on the ${route.name} route`, async () => {
        await mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) }).run();
        assert.equal(fetchCalls.length, 1);
      });
    }
    for (const baseUrl of ['http://localhost./', 'http://localhost.example/', 'http://127.0.0.1.nip.io/']) {
      it(`rejects ${baseUrl} on the ${route.name} route without a request`, async () => {
        const error = await rejection(mount({ model: route.model, auth: withBaseUrl(route.provider, baseUrl) }).run());
        assert.equal(error.kind, 'config');
        assert.equal(fetchCalls.length, 0, `a request was made to ${fetchCalls[0]?.url}`);
      });
    }
  }
});

// ---- 12. Response cap independent of chunking ----

function repeatedEvents(event: object, minBytes: number): Uint8Array {
  const one = new TextEncoder().encode(sseText([event]));
  const count = Math.ceil(minBytes / one.length);
  const out = new Uint8Array(count * one.length);
  for (let i = 0; i < count; i++) out.set(one, i * one.length);
  return out;
}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function chunkedResponse(chunks: Uint8Array[]): Response {
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

const chunkRoutes: { name: string; model?: Model; events: object[]; filler: object; answer: string }[] = [
  { name: 'openai', events: openAiEvents, filler: { type: 'response.in_progress', pad: 'p'.repeat(1000) }, answer: 'OpenAI answer.' },
  {
    name: 'anthropic',
    model: ANTHROPIC,
    events: anthropicEvents,
    filler: { type: 'ping', pad: 'p'.repeat(1000) },
    answer: 'Native answer.',
  },
];

describe('WebSearch response cap is independent of chunking', () => {
  for (const route of chunkRoutes) {
    const head = new TextEncoder().encode(sseText(route.events));
    const trailing = () => repeatedEvents(route.filler, responseCap() + 64 * 1024);

    it(`answers a ${route.name} stream whose bytes past the terminal event cross the cap, in one chunk`, async () => {
      respond = () => chunkedResponse([joinBytes(head, trailing())]);
      const result = await mount({ model: route.model }).run();
      assert.ok(result.content[0].text.includes(route.answer));
    });

    it(`answers a ${route.name} stream whose bytes past the terminal event cross the cap, in separate chunks`, async () => {
      respond = () => chunkedResponse([head, trailing()]);
      const result = await mount({ model: route.model }).run();
      assert.ok(result.content[0].text.includes(route.answer));
    });

    it(`fails a ${route.name} stream whose events before completion exceed the cap, in one chunk`, async () => {
      respond = () => chunkedResponse([joinBytes(trailing(), head)]);
      const error = await rejection(mount({ model: route.model }).run());
      const cap = responseCap();
      assert.match(error.message, new RegExp(`${cap} bytes|${cap / MiB} MiB`), `message does not name the cap: ${error.message}`);
    });
  }
});

// ---- 13. Tool description ----

describe('WebSearch tool description', () => {
  it('states the remote-error limit from MAX_REMOTE_DETAIL_CHARS', () => {
    const limit = numberExport('MAX_REMOTE_DETAIL_CHARS');
    assert.match(mount().tool.description, new RegExp(`\\b${limit}\\b`));
  });
});

// ---- 14. /websearch status when the credential lookup fails ----

describe('/websearch status when the credential lookup rejects', () => {
  const FAKE_KEY = 'sk-proj-STATUSKEY4242';
  for (const model of [undefined, ANTHROPIC]) {
    it(`notifies a fixed single-line diagnostic ${model ? 'with a native session model' : 'on the OpenAI route'}`, async () => {
      const mounted = mount(model ? { model } : {});
      (mounted.ctx.modelRegistry as { getProviderAuth: unknown }).getProviderAuth = async () => {
        throw new Error(`\x1b[31mlookup exploded\nkey=${FAKE_KEY}`);
      };
      await mounted.command.handler('status', mounted.ctx);
      assert.ok(mounted.state.notifications.length > 0, 'no notification');
      for (const [message] of mounted.state.notifications) {
        assert.ok(!message.includes(FAKE_KEY), `notification carries the key: ${JSON.stringify(message)}`);
        assert.ok(!message.includes('lookup exploded'), `notification carries the raw message: ${JSON.stringify(message)}`);
        assert.doesNotMatch(message, CONTROL);
      }
    });
  }
});

// ---- 15. Fractional timeoutSeconds ----

describe('webSearch.timeoutSeconds fractions', () => {
  it('ends a search with 0.0005 seconds in a WebSearchError, never a RangeError', async () => {
    respond = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    const mounted = mount({ settings: { webSearch: { timeoutSeconds: 0.0005 } } });
    let caught: unknown;
    try {
      await mounted.run();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof WebSearchError, `expected a WebSearchError, got ${String(caught)}`);
    assert.ok(caught.kind === 'config' || caught.kind === 'timeout', `unexpected kind ${caught.kind}`);
  });

  it('runs a search with 1.5 seconds', async () => {
    const result = await mount({ settings: { webSearch: { timeoutSeconds: 1.5 } } }).run();
    assert.ok(result.content[0].text.includes('OpenAI answer.'));
  });
});

// ---- 16. Credentials echoed as JSON escapes ----

/** `key` with its first `S` written as the JSON escape `\u0053`, so the raw bytes never carry the key. */
function jsonEscapedKey(key: string): string {
  assert.ok(key.includes('S'), `${key} has no S to escape`);
  return key.replace('S', '\\u0053');
}

/** `response` with every literal occurrence of `key` in its body replaced by its JSON-escaped spelling. */
async function escapeEcho(response: Response, key: string): Promise<Response> {
  const text = await response.text();
  assert.ok(text.includes(key), 'the fixture does not carry the key');
  return new Response(text.split(key).join(jsonEscapedKey(key)), { status: response.status, headers: response.headers });
}

describe('WebSearch redacts a credential the provider echoes as a JSON escape', () => {
  for (const route of SECRET_ROUTES.filter((r) => r.name === 'openai' || r.name === 'google')) {
    const opts = () => ({ model: route.model, auth: SECRET_AUTH });

    it(`redacts the escaped ${route.name} credential from an answer and citation title`, async () => {
      respond = () => escapeEcho(echoAnswer(route, route.key), route.key);
      const result = await mount(opts()).run();
      const text = result.content.map((c) => c.text).join('\n');
      assertNoKey(text, route.key, ['answer before', 'answer after'], 'tool result');
      assertNoKey(JSON.stringify(result.details), route.key, [], 'tool details');
    });

    it(`redacts the escaped ${route.name} credential from a successful /websearch test`, async () => {
      respond = () => escapeEcho(echoAnswer(route, route.key), route.key);
      const mounted = mount(opts());
      await mounted.command.handler('test', mounted.ctx);
      assert.match(mounted.state.notifications[0]?.[0] ?? '', /^WebSearch works/);
      for (const [message] of mounted.state.notifications) assertNoKey(message, route.key, ['answer before'], 'notification');
    });

    it(`redacts the escaped ${route.name} credential from an HTTP error body`, async () => {
      respond = () => escapeEcho(jsonError(401, `bad key ${route.key} end`), route.key);
      const mounted = mount(opts());
      const error = await rejection(mounted.run());
      assertNoKey(errorText(error), route.key, ['bad key', 'end'], 'tool error');
      assert.ok(mounted.state.notifications.length > 0);
      for (const [message] of mounted.state.notifications) assertNoKey(message, route.key, ['bad key'], 'notification');
    });

    it(`redacts the escaped ${route.name} credential from a stream error event`, async () => {
      respond = () => escapeEcho(sseErrorFor(route, `stream key ${route.key} end`), route.key);
      const error = await rejection(mount(opts()).run());
      assertNoKey(errorText(error), route.key, ['stream key', 'end'], 'tool error');
      const tested = mount(opts());
      await tested.command.handler('test', tested.ctx);
      assert.ok(tested.state.notifications.length > 0);
      for (const [message] of tested.state.notifications) assertNoKey(message, route.key, ['stream key'], 'notification');
    });
  }
});

// ---- 17. Transport error codes that carry the credential ----

const CODE_SHAPED_KEY = 'Ab0123456789xyz';
const CODE_SHAPED_AUTH: Record<string, Auth> = {
  openai: { auth: { apiKey: CODE_SHAPED_KEY }, source: 'OAuth' },
  anthropic: { auth: { apiKey: CODE_SHAPED_KEY }, source: 'ANTHROPIC_API_KEY' },
};

const transportShapes: { name: string; error: (value: string) => Error }[] = [
  { name: 'code', error: (value) => Object.assign(new TypeError('fetch failed'), { code: value }) },
  { name: 'cause.code', error: (value) => new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: value }) }) },
  {
    name: 'name',
    error: (value) => {
      const error = new Error('fetch failed');
      error.name = value;
      return error;
    },
  },
];

const RECOGNISED_CODES = ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'UND_ERR_CONNECT_TIMEOUT'];

describe('WebSearch keeps a credential-valued transport error code out', () => {
  for (const route of [
    { name: 'openai', model: undefined as Model | undefined },
    { name: 'anthropic', model: ANTHROPIC },
  ]) {
    for (const shape of transportShapes) {
      it(`omits a ${shape.name} equal to the credential on the ${route.name} route`, async () => {
        respond = () => {
          throw shape.error(CODE_SHAPED_KEY);
        };
        const error = await rejection(mount({ model: route.model, auth: CODE_SHAPED_AUTH }).run());
        assert.ok(!errorText(error).includes(CODE_SHAPED_KEY), `tool error carries the credential: ${error.message}`);
        const mounted = mount({ model: route.model, auth: CODE_SHAPED_AUTH });
        await mounted.command.handler('test', mounted.ctx);
        assert.ok(mounted.state.notifications.length > 0);
        for (const [message] of mounted.state.notifications) {
          assert.ok(!message.includes(CODE_SHAPED_KEY), `notification carries the credential: ${message}`);
        }
      });
    }

    for (const code of RECOGNISED_CODES) {
      it(`names the recognised cause.code ${code} on the ${route.name} route`, async () => {
        respond = () => {
          throw transportShapes[1].error(code);
        };
        const error = await rejection(mount({ model: route.model, auth: CODE_SHAPED_AUTH }).run());
        assert.ok(error.message.includes(code), `tool error does not name ${code}: ${error.message}`);
      });
    }
  }
});

// ---- 18. Short credentials leave the protocol intact ----

const SHORT_ANSWER = 'The data event type answer.';
/** `base` is the credential base URL; the OpenAI route sends only to OpenAI's endpoint. */
const shortKeyRoutes: { name: string; model?: Model; provider: string; base: string; events: object[] }[] = [
  {
    name: 'openai',
    provider: 'openai',
    base: 'https://api.openai.com/v1',
    events: [
      openAiEvents[0],
      {
        type: 'response.output_item.done',
        item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: SHORT_ANSWER, annotations: [] }] },
      },
      openAiEvents[2],
    ],
  },
  {
    name: 'anthropic',
    model: ANTHROPIC,
    provider: 'anthropic',
    base: 'http://127.0.0.1:8080/v1',
    events: anthropicEvents.map((e) =>
      e.type === 'content_block_delta' ? { ...e, delta: { type: 'text_delta', text: SHORT_ANSWER } } : e,
    ),
  },
];

/** SSE with an `event:` line naming each event's type, as the providers send it. */
function namedSseText(events: object[]): string {
  return events.map((e) => `event: ${String((e as { type?: unknown }).type ?? 'message')}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

describe('WebSearch with a credential shorter than MIN_REDACTED_KEY_CHARS', () => {
  it('exports MIN_REDACTED_KEY_CHARS from errors.ts as 8', () => {
    assert.equal(errorsModule.MIN_REDACTED_KEY_CHARS, 8);
  });

  for (const route of shortKeyRoutes) {
    for (const key of ['data', 'event', 'type']) {
      it(`parses a ${route.name} stream and keeps the answer with the key ${JSON.stringify(key)}`, async () => {
        respond = () => new Response(namedSseText(route.events), { status: 200 });
        const auth = withBaseUrl(route.provider, route.base);
        const entry = auth[route.provider];
        assert.ok(entry);
        entry.auth.apiKey = key;
        const result = await mount({ model: route.model, auth }).run();
        assert.equal(fetchCalls.length, 1);
        assert.ok(result.content[0].text.includes(SHORT_ANSWER), `answer lost: ${JSON.stringify(result.content[0].text.slice(0, 300))}`);
      });
    }
  }
});

// ---- 19. Byte caps count the original wire bytes ----

const LONG_KEY = `sk-${'A1b2c3d4'.repeat(25)}`;
const longKeyRoutes: { name: string; model?: Model; provider: string; filler: object; events: object[] }[] = [
  { name: 'openai', provider: 'openai', filler: { type: 'response.in_progress', pad: LONG_KEY }, events: openAiEvents },
  { name: 'anthropic', model: ANTHROPIC, provider: 'anthropic', filler: { type: 'ping', pad: LONG_KEY }, events: anthropicEvents },
];

function longKeyAuth(provider: string): Record<string, Auth> {
  return { [provider]: { auth: { apiKey: LONG_KEY }, source: 'stored credential' } };
}

describe('WebSearch byte caps count wire bytes, not redacted bytes', () => {
  for (const route of longKeyRoutes) {
    it(`fails a ${route.name} stream whose echoed-key events exceed MAX_RESPONSE_BYTES before completion`, async () => {
      const cap = responseCap();
      const filler = repeatedEvents(route.filler, cap + 64 * 1024);
      respond = () => chunkedResponse([filler, new TextEncoder().encode(sseText(route.events))]);
      const error = await rejection(mount({ model: route.model, auth: longKeyAuth(route.provider) }).run());
      assert.match(error.message, new RegExp(`${cap} bytes|${cap / MiB} MiB`), `message does not name the cap: ${error.message}`);
      assert.ok(!errorText(error).includes(LONG_KEY), 'the error carries the credential');
    });

    it(`cuts a ${route.name} error body at 64 KiB of wire bytes when it repeats the key`, async () => {
      const marker = 'TAILMARKER';
      const body = `{"pad":"${LONG_KEY.repeat(400)}","error":{"message":"${marker}"}}`;
      assert.ok(new TextEncoder().encode(body).length > 64 * 1024 + 1024);
      respond = () => new Response(body, { status: 500, headers: { 'content-type': 'application/json' } });
      const error = await rejection(mount({ model: route.model, auth: longKeyAuth(route.provider) }).run());
      assert.ok(!errorText(error).includes(marker), `the error reads past 64 KiB of wire bytes: ${error.message}`);
      assert.ok(!errorText(error).includes(LONG_KEY), 'the error carries the credential');
    });
  }
});

// ---- 20. Credentials equal to protocol values ----

const protocolKeyRoutes: { route: (typeof shortKeyRoutes)[number]; key: string }[] = [
  { route: shortKeyRoutes[1], key: 'message_stop' },
  { route: shortKeyRoutes[1], key: 'content_block_delta' },
  { route: shortKeyRoutes[0], key: 'response.completed' },
];

describe('WebSearch with a credential equal to a protocol value', () => {
  for (const { route, key } of protocolKeyRoutes) {
    it(`parses a ${route.name} stream and keeps the answer with the key ${JSON.stringify(key)}`, async () => {
      assert.ok(key.length >= 8);
      respond = () => new Response(namedSseText(route.events), { status: 200 });
      const auth = withBaseUrl(route.provider, route.base);
      const entry = auth[route.provider];
      assert.ok(entry);
      entry.auth.apiKey = key;
      const result = await mount({ model: route.model, auth }).run();
      assert.equal(fetchCalls.length, 1);
      assert.ok(result.content[0].text.includes(SHORT_ANSWER), `answer lost: ${JSON.stringify(result.content[0].text.slice(0, 300))}`);
    });
  }
});

// ---- 21. Deeply nested unused fields ----

const DEEP_ARRAYS = '['.repeat(10_000) + ']'.repeat(10_000);

/** `events` as SSE with `"meta": DEEP_ARRAYS` spliced into the event of type `completion`. */
function deepNestedSse(events: object[], completion: string): string {
  return events
    .map((e) => {
      const json = JSON.stringify(e);
      const data = (e as { type?: unknown }).type === completion ? `${json.slice(0, -1)},"meta":${DEEP_ARRAYS}}` : json;
      return `data: ${data}\n\n`;
    })
    .join('');
}

const deepRoutes: { name: string; model?: Model; events: object[]; completion: string; answer: string }[] = [
  { name: 'openai', events: openAiEvents, completion: 'response.completed', answer: 'OpenAI answer.' },
  { name: 'anthropic', model: ANTHROPIC, events: anthropicEvents, completion: 'message_stop', answer: 'Native answer.' },
];

describe('WebSearch parses an event with deeply nested unused metadata', () => {
  for (const route of deepRoutes) {
    it(`succeeds on a ${route.name} completion event carrying 10 000 nested arrays`, async () => {
      const body = deepNestedSse(route.events, route.completion);
      assert.ok(body.includes(DEEP_ARRAYS));
      assert.ok(new TextEncoder().encode(body).length < 64 * 1024);
      respond = () => new Response(body, { status: 200 });
      const result = await mount({ model: route.model }).run();
      assert.ok(result.content[0].text.includes(route.answer), `answer lost: ${JSON.stringify(result.content[0].text.slice(0, 300))}`);
    });
  }
});

// ---- 22. A credential equal to an allowlisted transport code ----

const ALLOWLISTED_KEY = 'ECONNREFUSED';
const ALLOWLISTED_AUTH: Record<string, Auth> = {
  openai: { auth: { apiKey: ALLOWLISTED_KEY }, source: 'OAuth' },
  anthropic: { auth: { apiKey: ALLOWLISTED_KEY }, source: 'ANTHROPIC_API_KEY' },
};

describe('WebSearch keeps a credential equal to an allowlisted transport code out', () => {
  for (const route of [
    { name: 'openai', model: undefined as Model | undefined },
    { name: 'anthropic', model: ANTHROPIC },
  ]) {
    for (const shape of transportShapes.filter((s) => s.name !== 'name')) {
      it(`omits a ${shape.name} ${ALLOWLISTED_KEY} that equals the credential on the ${route.name} route`, async () => {
        respond = () => {
          throw shape.error(ALLOWLISTED_KEY);
        };
        const error = await rejection(mount({ model: route.model, auth: ALLOWLISTED_AUTH }).run());
        assert.ok(!errorText(error).includes(ALLOWLISTED_KEY), `tool error carries the credential: ${error.message}`);
        const mounted = mount({ model: route.model, auth: ALLOWLISTED_AUTH });
        await mounted.command.handler('test', mounted.ctx);
        assert.ok(mounted.state.notifications.length > 0);
        for (const [message] of mounted.state.notifications) {
          assert.ok(!message.includes(ALLOWLISTED_KEY), `notification carries the credential: ${message}`);
        }
      });
    }
  }
});

// ---- 23. Raw fallbacks and cuts carry no credential ----

function anthropicSplitToolInput(key: string): Response {
  const half = Math.floor(key.length / 2);
  return new Response(
    sseText([
      anthropicEvents[0],
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: `{"query": "before ${key.slice(0, half)}` },
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: `${key.slice(half)} after` } },
      { type: 'content_block_stop', index: 0 },
      ...anthropicEvents.slice(1),
    ]),
    { status: 200 },
  );
}

/** The error text and every notification from a search and a `/websearch test` that `respond` answers. */
async function failureTexts(route: SecretRoute): Promise<string[]> {
  const error = await rejection(mount({ model: route.model, auth: SECRET_AUTH }).run());
  const mounted = mount({ model: route.model, auth: SECRET_AUTH });
  await mounted.command.handler('test', mounted.ctx);
  assert.ok(mounted.state.notifications.length > 0);
  return [errorText(error), ...mounted.state.notifications.map(([message]) => message)];
}

describe('WebSearch redacts a credential from raw fallback text', () => {
  for (const route of SECRET_ROUTES) {
    it(`redacts the ${route.name} credential from a JSON error body without a message field`, async () => {
      respond = () =>
        new Response(JSON.stringify({ diagnostic: `before ${route.key} after` }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      for (const text of await failureTexts(route)) assertNoKey(text, route.key, [], 'error text');
    });

    it(`redacts the ${route.name} credential from a non-JSON error body`, async () => {
      respond = () => new Response(`plain before ${route.key} after`, { status: 500 });
      for (const text of await failureTexts(route)) assertNoKey(text, route.key, [], 'error text');
    });

    it(`leaves no 8-character prefix of the ${route.name} credential where the remote detail cut falls inside it`, async () => {
      const prefix = route.key.slice(0, 8);
      for (let pad = 140; pad <= 220; pad++) {
        const message = `${'p'.repeat(pad)}${route.key} after`;
        for (const make of [() => jsonError(500, message), () => sseErrorFor(route, message)]) {
          respond = make;
          const error = await rejection(mount({ model: route.model, auth: SECRET_AUTH }).run());
          const text = errorText(error);
          assert.ok(!text.includes(prefix), `pad ${pad}: the error carries a cut credential: ${JSON.stringify(error.message)}`);
        }
      }
    });
  }

  it('redacts the Anthropic credential split across partial_json deltas from malformed tool input', async () => {
    respond = () => anthropicSplitToolInput(ANTHROPIC_KEY);
    for (const text of await failureTexts(SECRET_ROUTES[1])) assertNoKey(text, ANTHROPIC_KEY, [], 'error text');
  });
});

// ---- 24. The output boundary: every string leaving WebSearch ----

const SECRET_MARKER = '[secret]';

/** `key` as the credential of every route. */
function keyAuth(key: string): Record<string, Auth> {
  return {
    openai: { auth: { apiKey: key }, source: 'OAuth' },
    anthropic: { auth: { apiKey: key }, source: 'ANTHROPIC_API_KEY' },
    google: { auth: { apiKey: key }, source: 'stored credential' },
  };
}

/** The error, its notifications, and every notification from a `/websearch test` that `respond` answers. */
async function boundaryFailureTexts(
  model: Model | undefined,
  key: string,
): Promise<{ error: InstanceType<typeof WebSearchError>; texts: string[] }> {
  const mounted = mount({ model, auth: keyAuth(key) });
  const error = await rejection(mounted.run());
  const tested = mount({ model, auth: keyAuth(key) });
  await tested.command.handler('test', tested.ctx);
  assert.ok(tested.state.notifications.length > 0);
  const texts = [errorText(error), ...[...mounted.state.notifications, ...tested.state.notifications].map(([message]) => message)];
  return { error, texts };
}

describe('WebSearch redacts a credential equal to text the extension emits', () => {
  it('keeps a Google credential MAX_TOKENS out of the incomplete-answer error', async () => {
    const key = 'MAX_TOKENS';
    assert.ok(key.length >= 8);
    respond = () =>
      new Response(sseText([{ ...googleChunks[0], candidates: [{ ...googleChunks[0].candidates[0], finishReason: 'MAX_TOKENS' }] }]), {
        status: 200,
      });
    const { texts } = await boundaryFailureTexts(GOOGLE, key);
    for (const text of texts) assertNoKey(text, key, [], 'error text');
  });

  it('keeps an Anthropic credential max_tokens out of the incomplete-answer error', async () => {
    const key = 'max_tokens';
    assert.ok(key.length >= 8);
    respond = () =>
      new Response(sseText(anthropicEvents.map((e) => (e.type === 'message_delta' ? { ...e, delta: { stop_reason: 'max_tokens' } } : e))), {
        status: 200,
      });
    const { texts } = await boundaryFailureTexts(ANTHROPIC, key);
    for (const text of texts) assertNoKey(text, key, [], 'error text');
  });

  it('keeps a credential Sources: out of a successful answer with sources, its details and /websearch test', async () => {
    const key = 'Sources:';
    assert.ok(key.length >= 8);
    respond = () => new Response(sseText(googleChunks), { status: 200 });
    const result = await mount({ model: GOOGLE, auth: keyAuth(key) }).run();
    const text = result.content.map((c) => c.text).join('\n');
    assertNoKey(text, key, ['Native answer.', 'https://example.com/'], 'tool result');
    assertNoKey(JSON.stringify(result.details), key, [], 'tool details');
    const tested = mount({ model: GOOGLE, auth: keyAuth(key) });
    await tested.command.handler('test', tested.ctx);
    assert.ok(tested.state.notifications.length > 0);
    for (const [message] of tested.state.notifications) assertNoKey(message, key, [], 'notification');
  });
});

describe('WebSearch redaction marker', () => {
  it(`replaces an echoed credential with ${SECRET_MARKER} and keeps the remote detail within MAX_REMOTE_DETAIL_CHARS`, async () => {
    const key = 'ab12CD34';
    assert.equal(key.length, numberExport('MIN_REDACTED_KEY_CHARS'));
    respond = () => jsonError(401, key.repeat(100));
    const error = await rejection(mount({ auth: keyAuth(key) }).run());
    assertNoKey(errorText(error), key, [SECRET_MARKER], 'tool error');
    const echoed = /HTTP 401: (.*?)\)\. /.exec(error.detail);
    assert.ok(echoed, `unexpected detail: ${error.detail.slice(0, 80)}`);
    const remote = echoed[1].length;
    assert.ok(remote <= numberExport('MAX_REMOTE_DETAIL_CHARS'), `the redacted remote detail is ${remote} characters long`);
  });
});

describe('WebSearch with a credential that collides with the redaction marker', () => {
  const marker = SECRET_MARKER;
  const doubled = `${SECRET_MARKER}${SECRET_MARKER}`;
  // Each redaction pass halves a run of echoes, so 2, 4 and 8 echoes recreate the credential whether text is redacted once, twice or three times.
  const runs = [2, 4, 8];
  const google = (key: string): SecretRoute => ({ name: 'google', model: GOOGLE, key });

  /** Asserts `key` is absent from the tool result, its details and every `/websearch test` notification. */
  async function assertAnswerWithoutKey(key: string, echoed: string) {
    respond = () => echoAnswer(google(key), echoed);
    const result = await mount({ model: GOOGLE, auth: keyAuth(key) }).run();
    assertNoKey(result.content.map((c) => c.text).join('\n'), key, ['answer before', 'answer after'], 'tool result');
    assertNoKey(JSON.stringify(result.details), key, [], 'tool details');
    const tested = mount({ model: GOOGLE, auth: keyAuth(key) });
    await tested.command.handler('test', tested.ctx);
    assert.ok(tested.state.notifications.length > 0);
    for (const [message] of tested.state.notifications) assertNoKey(message, key, [], 'notification');
  }

  it(`keeps a credential equal to ${marker} out of an HTTP error and its notifications`, async () => {
    respond = () => jsonError(401, `bad key ${marker} end`);
    const { texts } = await boundaryFailureTexts(undefined, marker);
    for (const text of texts) assertNoKey(text, marker, [], 'error text');
  });

  it(`keeps a credential equal to ${marker} out of a successful answer with sources, its details and /websearch test`, async () => {
    await assertAnswerWithoutKey(marker, marker);
  });

  it(`keeps a credential ${doubled} echoed 2, 4 or 8 times in a row out of an HTTP error and its notifications`, async () => {
    for (const run of runs) {
      respond = () => jsonError(401, `bad key ${doubled.repeat(run)} end`);
      const { texts } = await boundaryFailureTexts(undefined, doubled);
      for (const text of texts) assertNoKey(text, doubled, [], `error text after ${run} echoes`);
    }
  });

  it(`keeps a credential ${doubled} echoed 2, 4 or 8 times in a row out of a successful answer with sources, its details and /websearch test`, async () => {
    for (const run of runs) await assertAnswerWithoutKey(doubled, doubled.repeat(run));
  });

  it(`keeps a credential ${doubled} echoed once out of a successful answer with sources`, async () => {
    await assertAnswerWithoutKey(doubled, doubled);
  });

  it(`keeps the remote detail within MAX_REMOTE_DETAIL_CHARS when a credential equal to ${marker} is echoed repeatedly`, async () => {
    respond = () => jsonError(401, marker.repeat(100));
    const error = await rejection(mount({ auth: keyAuth(marker) }).run());
    const echoed = /HTTP 401: (.*?)\)\. Run \/login/.exec(error.detail);
    assert.ok(echoed, `unexpected detail: ${error.detail.slice(0, 80)}`);
    const remote = echoed[1].length;
    assert.ok(remote <= numberExport('MAX_REMOTE_DETAIL_CHARS'), `the redacted remote detail is ${remote} characters long`);
    assertNoKey(errorText(error), marker, [], 'tool error');
  });
});

describe('WebSearch redaction fallback length', () => {
  // The key holds the marker and every ASCII fill candidate the fallback tries first, so the fallback applies and must
  // still find a fill; formatting joins title and URI into the key after route redaction, at the source byte cap.
  const key = `${SECRET_MARKER} - *#~`;
  const title = SECRET_MARKER;
  const uriHead = '*#~ - *#~';
  const ASCII = /^[\x00-\x7f]*$/;
  const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');

  async function sourcesAtCap() {
    const cap = formatModule.MAX_SOURCES_BYTES;
    assert.equal(typeof cap, 'number');
    const prefix = `\n\nSources:\n1. ${title} - ${uriHead}`;
    const uri = `${uriHead}${'x'.repeat((cap as number) - byteLength(prefix))}`;
    respond = () =>
      new Response(
        sseText([
          {
            ...googleChunks[0],
            candidates: [
              {
                ...googleChunks[0].candidates[0],
                groundingMetadata: { webSearchQueries: ['q'], groundingChunks: [{ web: { uri, title } }] },
              },
            ],
          },
        ]),
        { status: 200 },
      );
    const result = await mount({ model: GOOGLE, auth: keyAuth(key) }).run();
    const text = result.content.map((c) => c.text).join('\n');
    const start = text.indexOf('\n\nSources:');
    assert.ok(start >= 0, `no sources block: ${JSON.stringify(text.slice(0, 120))}`);
    return { cap: cap as number, text, details: JSON.stringify(result.details), block: text.slice(start) };
  }

  it('keeps a Gemini sources block that the fallback redacts within MAX_SOURCES_BYTES in bytes and characters', async () => {
    const { cap, text, details, block } = await sourcesAtCap();
    assertNoKey(text, key, ['Native answer.'], 'tool result');
    assertNoKey(details, key, [], 'tool details');
    assert.ok(block.length <= cap, `the sources block is ${block.length} UTF-16 characters, over ${cap}`);
    assert.ok(byteLength(block) <= cap, `the sources block is ${byteLength(block)} bytes, over ${cap}`);
  });

  it('fills with an ASCII character when the credential lacks one', async () => {
    const { text, details } = await sourcesAtCap();
    assertNoKey(text, key, ['Native answer.'], 'tool result');
    assert.match(text, ASCII, `the redacted tool result has a non-ASCII character: ${JSON.stringify(text.match(/[^\x00-\x7f]+/)?.[0])}`);
    assert.match(
      details,
      ASCII,
      `the redacted tool details have a non-ASCII character: ${JSON.stringify(details.match(/[^\x00-\x7f]+/)?.[0])}`,
    );
  });
});

const FIXTURE_KEY = 'fixture-secret-key-0001';

describe('WebSearch normalises remote text before it redacts the credential', () => {
  const routes: { name: string; model?: Model }[] = [
    { name: 'openai' },
    { name: 'anthropic', model: ANTHROPIC },
    { name: 'google', model: GOOGLE },
  ];
  const split = `${FIXTURE_KEY.slice(0, 7)}\u0000${FIXTURE_KEY.slice(7)}`;
  for (const route of routes) {
    it(`keeps a ${route.name} credential split by a control character out of an HTTP error`, async () => {
      respond = () => jsonError(401, `bad ${split} end`);
      const { texts } = await boundaryFailureTexts(route.model, FIXTURE_KEY);
      for (const text of texts) assertNoKey(text, FIXTURE_KEY, [], 'error text');
      assert.ok(texts[0].includes('bad') && texts[0].includes('end'), `the error lost the decoded detail: ${texts[0].slice(0, 300)}`);
    });

    it(`keeps a ${route.name} credential split by a control character out of a stream error`, async () => {
      respond = () => sseErrorFor({ name: route.name, model: route.model, key: FIXTURE_KEY }, `bad ${split} end`);
      const { texts } = await boundaryFailureTexts(route.model, FIXTURE_KEY);
      for (const text of texts) assertNoKey(text, FIXTURE_KEY, [], 'error text');
    });
  }
});

/** `FIXTURE_KEY` with its `f` written as the JSON escape `\u0066`. */
const ESCAPED_FIXTURE_KEY = `\\u0066${FIXTURE_KEY.slice(1)}`;
const WIRE_MARKER = 'WIREMARKER';

function assertNoWireText(texts: string[], what: string) {
  for (const text of texts) {
    assert.ok(!text.includes(ESCAPED_FIXTURE_KEY), `${what} carries the escaped credential: ${JSON.stringify(text.slice(0, 300))}`);
    assert.ok(!text.includes(FIXTURE_KEY), `${what} carries the credential: ${JSON.stringify(text.slice(0, 300))}`);
    assert.ok(!text.includes(WIRE_MARKER), `${what} carries undecoded wire text: ${JSON.stringify(text.slice(0, 300))}`);
  }
}

describe('WebSearch never emits undecoded wire text', () => {
  const routes: { name: string; model?: Model }[] = [
    { name: 'openai' },
    { name: 'anthropic', model: ANTHROPIC },
    { name: 'google', model: GOOGLE },
  ];
  const errorBodies: { name: string; body: () => string }[] = [
    {
      name: 'a valid JSON error body without a recognized message field',
      body: () => `{"diagnostic":"before ${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER} after"}`,
    },
    { name: 'a malformed JSON error body', body: () => `{"diagnostic":"before ${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER} after` },
    {
      name: 'an error body truncated at the error-body cap',
      body: () => `{"error":{"message":"before ${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER} ${'y'.repeat(70 * 1024)}"}}`,
    },
  ];
  for (const route of routes) {
    for (const { name, body } of errorBodies) {
      it(`reports ${name} on the ${route.name} route with fixed text and the HTTP status`, async () => {
        respond = () => new Response(body(), { status: 500, headers: { 'content-type': 'application/json' } });
        const { error, texts } = await boundaryFailureTexts(route.model, FIXTURE_KEY);
        assert.match(error.message, /HTTP 500/);
        assertNoWireText(texts, 'error text');
      });
    }

    for (const data of [`{"type":"x","m":"${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER}`, `"${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER}"`]) {
      it(`reports an unusable stream event ${JSON.stringify(data.slice(0, 12))} on the ${route.name} route with fixed text`, async () => {
        respond = () => new Response(`data: ${data}\n\n`, { status: 200 });
        const { error, texts } = await boundaryFailureTexts(route.model, FIXTURE_KEY);
        assert.equal(error.kind, 'contract');
        assertNoWireText(texts, 'error text');
      });
    }
  }

  it('reports malformed Anthropic tool input with fixed text', async () => {
    respond = () =>
      new Response(
        sseText([
          anthropicEvents[0],
          {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: `{"query": "${ESCAPED_FIXTURE_KEY} ${WIRE_MARKER}` },
          },
          { type: 'content_block_stop', index: 0 },
          ...anthropicEvents.slice(1),
        ]),
        { status: 200 },
      );
    const { error, texts } = await boundaryFailureTexts(ANTHROPIC, FIXTURE_KEY);
    assert.equal(error.kind, 'contract');
    assertNoWireText(texts, 'error text');
  });

  for (const route of routes) {
    it(`keeps the decoded, redacted message of a recognized error field on the ${route.name} route`, async () => {
      respond = () =>
        new Response(`{"error":{"message":"decoded ${ESCAPED_FIXTURE_KEY} detail"}}`, {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      const { error, texts } = await boundaryFailureTexts(route.model, FIXTURE_KEY);
      assertNoWireText(texts, 'error text');
      assert.match(error.message, /HTTP 500: decoded \S+ detail/);
    });
  }
});

// ---- Token usage on the tool result ----

type Pricing = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };
type UsageResult = ToolResult & { usage?: unknown };

/** Per-million-token prices, chosen so each cost component differs. */
const PRICING: Pricing = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const FREE: Pricing = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** pi-ai's `calculateCost` for a model without pricing tiers or 1h cache writes. */
function expectedCost(tokens: Tokens, pricing: Pricing) {
  const input = (pricing.input / 1_000_000) * tokens.input;
  const output = (pricing.output / 1_000_000) * tokens.output;
  const cacheRead = (pricing.cacheRead / 1_000_000) * tokens.cacheRead;
  const cacheWrite = (pricing.cacheWrite / 1_000_000) * tokens.cacheWrite;
  return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

function assertUsage(result: UsageResult, tokens: Tokens, pricing: Pricing) {
  assert.ok(result.usage, 'the tool result carries no usage');
  const usage = result.usage as Tokens & { totalTokens: number; cost: Record<string, number> };
  assert.deepEqual(
    { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, totalTokens: usage.totalTokens },
    { ...tokens, totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite },
  );
  assert.ok(usage.cost, 'usage carries no cost');
  for (const [key, value] of Object.entries(expectedCost(tokens, pricing))) {
    assert.equal(typeof usage.cost[key], 'number', `usage.cost.${key} is not a number`);
    assert.ok(Math.abs(usage.cost[key] - value) < 1e-12, `usage.cost.${key} is ${usage.cost[key]}, expected ${value}`);
  }
}

function priced(model: Model, pricing: Pricing): Model {
  return { ...model, cost: { ...pricing } } as Model;
}

/** Runs the tool with a registry whose `find` prices only the configured OpenAI model. */
function runWithRegistry(mounted: ReturnType<typeof mount>, pricing: Pricing): Promise<UsageResult> {
  const openAiModel = {
    provider: 'openai',
    api: 'openai-codex-responses',
    id: configModule.DEFAULT_CONFIG.model,
    baseUrl: 'https://api.openai.com/v1',
    cost: { ...pricing },
  };
  const ctx = mounted.ctx as { modelRegistry: Record<string, unknown> };
  const find = (provider: string, id: string) => (provider === 'openai' && id === openAiModel.id ? openAiModel : undefined);
  return mounted.tool.execute('call-1', { query: 'q' }, undefined, undefined, {
    ...ctx,
    modelRegistry: { ...ctx.modelRegistry, find },
  }) as Promise<UsageResult>;
}

/** A Responses usage whose total differs from the sum of its classes, with reasoning as a subset of output. */
const REASONING_USAGE = { input_tokens: 10, output_tokens: 7, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 25 };

/** A Responses usage whose reasoning count exceeds its output count. */
const REASONING_ABOVE_OUTPUT_USAGE = { ...REASONING_USAGE, output_tokens_details: { reasoning_tokens: 9 } };

function responsesWithUsage(usage: Record<string, unknown>): object[] {
  return [...openAiEvents.slice(0, 2), { type: 'response.completed', response: { status: 'completed', output: [], usage } }];
}

/** Every numeric field of `usage`, at any depth, is a finite number >= 0. */
function assertFiniteUsage(result: UsageResult) {
  assert.ok(result.usage, 'the tool result carries no usage');
  const visit = (value: unknown, path: string) => {
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value) && value >= 0, `${path} is ${value}`);
    } else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) visit(child, `${path}.${key}`);
    }
  };
  visit(result.usage, 'usage');
  const usage = result.usage as { cost?: Record<string, unknown> };
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']) {
    assert.equal(typeof (result.usage as Record<string, unknown>)[key], 'number', `usage.${key} is not a number`);
  }
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total']) {
    assert.equal(typeof usage.cost?.[key], 'number', `usage.cost.${key} is not a number`);
  }
}

/** pi-ai's `calculateCost` with a 1h cache-write split: the cache-write and total costs. */
function assertCacheWriteCost(result: UsageResult, cacheWrite: number, expected: number) {
  assert.ok(result.usage, 'the tool result carries no usage');
  const usage = result.usage as Tokens & { cost: Record<string, number> };
  assert.equal(usage.cacheWrite, cacheWrite);
  assert.ok(Math.abs(usage.cost.cacheWrite - expected) < 1e-12, `usage.cost.cacheWrite is ${usage.cost.cacheWrite}, expected ${expected}`);
  const sum = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
  assert.ok(Math.abs(usage.cost.total - sum) < 1e-12, `usage.cost.total is ${usage.cost.total}, expected ${sum}`);
}

/** Token classes and cost as pi-ai prices them, with the provider's own total and reasoning count. */
function assertProviderTotals(result: UsageResult, tokens: Tokens, reported: { totalTokens: number; reasoning: number }) {
  assert.ok(result.usage, 'the tool result carries no usage');
  const usage = result.usage as Tokens & { totalTokens: number; reasoning?: number; cost: Record<string, number> };
  assert.deepEqual({ input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite }, tokens);
  assert.equal(usage.totalTokens, reported.totalTokens, 'usage.totalTokens is not the provider total');
  assert.equal(usage.reasoning, reported.reasoning, 'usage.reasoning is not the provider reasoning count');
  for (const [key, value] of Object.entries(expectedCost(tokens, PRICING))) {
    assert.ok(Math.abs(usage.cost[key] - value) < 1e-12, `usage.cost.${key} is ${usage.cost[key]}, expected ${value}`);
  }
}

describe('WebSearch token usage on the tool result', () => {
  it('reports the OpenAI route usage priced by the configured OpenAI model', async () => {
    const result = await runWithRegistry(mount(), PRICING);
    assertUsage(result, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, PRICING);
  });

  it('reports the Anthropic route usage, with cache reads and writes, priced by the session model', async () => {
    respond = () =>
      new Response(
        sseText([
          {
            type: 'message_start',
            message: { usage: { input_tokens: 10, cache_read_input_tokens: 200, cache_creation_input_tokens: 40 } },
          },
          ...anthropicEvents.slice(1),
        ]),
        { status: 200 },
      );
    const result = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assertUsage(result, { input: 10, output: 5, cacheRead: 200, cacheWrite: 40 }, PRICING);
  });

  it('reports the Google route usage priced by the session model', async () => {
    const result = (await mount({ model: priced(GOOGLE, PRICING) }).run()) as UsageResult;
    assertUsage(result, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, PRICING);
  });

  it('reports the xAI route usage priced by the session model', async () => {
    const result = (await mount({ model: priced(XAI, PRICING) }).run()) as UsageResult;
    assertUsage(result, { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, PRICING);
  });

  it('reports an all-zero cost for a model without pricing', async () => {
    const result = (await mount({ model: priced(ANTHROPIC, FREE) }).run()) as UsageResult;
    assertUsage(result, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, FREE);
  });

  it('keeps details.usage as input and output only', async () => {
    const result = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assert.deepEqual(result.details.usage, { input: 10, output: 5 });
  });

  it('omits usage when the provider reports none', async () => {
    respond = () =>
      new Response(sseText([...openAiEvents.slice(0, 2), { type: 'response.completed', response: { status: 'completed', output: [] } }]), {
        status: 200,
      });
    const result = await runWithRegistry(mount(), PRICING);
    assert.equal(result.content[0].text.includes('OpenAI answer.'), true);
    assert.equal('usage' in result, false, 'a result without provider usage carries a usage field');
  });

  it('keeps every usage field finite and non-negative for Responses counters of 1e308 on the OpenAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage({ input_tokens: 1e308, output_tokens: 1e308 })), { status: 200 });
    assertFiniteUsage(await runWithRegistry(mount(), PRICING));
  });

  it('keeps every usage field finite and non-negative for Responses counters of 1e308 on the xAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage({ input_tokens: 1e308, output_tokens: 1e308 })), { status: 200 });
    assertFiniteUsage((await mount({ model: priced(XAI, PRICING) }).run()) as UsageResult);
  });

  it('keeps every usage field finite and non-negative for Gemini candidate and thought counters of 1e308', async () => {
    respond = () =>
      new Response(
        sseText([{ ...googleChunks[0], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1e308, thoughtsTokenCount: 1e308 } }]),
        {
          status: 200,
        },
      );
    assertFiniteUsage((await mount({ model: priced(GOOGLE, PRICING) }).run()) as UsageResult);
  });

  it('prices the final non-null message_delta input over the message_start input on the Anthropic route', async () => {
    respond = () =>
      new Response(
        sseText([
          ...anthropicEvents.slice(0, 4),
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 100, output_tokens: 5 } },
          { type: 'message_stop' },
        ]),
        { status: 200 },
      );
    const result = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assertUsage(result, { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 }, PRICING);
    assert.deepEqual(result.details.usage, { input: 10, output: 5 });
  });

  it('prices a message_delta-only input when message_start reports no input on the Anthropic route', async () => {
    respond = () =>
      new Response(
        sseText([
          { type: 'message_start', message: {} },
          ...anthropicEvents.slice(1, 4),
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 100, output_tokens: 5 } },
          { type: 'message_stop' },
        ]),
        { status: 200 },
      );
    const result = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assertUsage(result, { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 }, PRICING);
    assert.equal(result.details.usage, undefined);
  });

  it('prices Anthropic one-hour cache writes at twice the input rate', async () => {
    respond = () =>
      new Response(
        sseText([
          {
            type: 'message_start',
            message: {
              usage: {
                input_tokens: 10,
                cache_creation_input_tokens: 40,
                cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 40 },
              },
            },
          },
          ...anthropicEvents.slice(1),
        ]),
        { status: 200 },
      );
    const usage = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assertCacheWriteCost(usage, 40, 0.00024);
  });

  it('prices mixed five-minute and one-hour Anthropic cache writes reported by message_delta', async () => {
    respond = () =>
      new Response(
        sseText([
          { type: 'message_start', message: { usage: { input_tokens: 10, cache_creation_input_tokens: 0 } } },
          ...anthropicEvents.slice(1, 4),
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: {
              output_tokens: 5,
              cache_creation_input_tokens: 40,
              cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 10 },
            },
          },
          { type: 'message_stop' },
        ]),
        { status: 200 },
      );
    const usage = (await mount({ model: priced(ANTHROPIC, PRICING) }).run()) as UsageResult;
    assertCacheWriteCost(usage, 40, (PRICING.cacheWrite * 30 + PRICING.input * 2 * 10) / 1_000_000);
  });

  it('keeps the Gemini totalTokenCount and reports thoughts as reasoning on a grounded answer', async () => {
    respond = () =>
      new Response(
        sseText([
          {
            ...googleChunks[0],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 20 },
          },
        ]),
        {
          status: 200,
        },
      );
    const result = (await mount({ model: priced(GOOGLE, PRICING) }).run()) as UsageResult;
    assertProviderTotals(result, { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 }, { totalTokens: 20, reasoning: 2 });
  });

  it('keeps the Responses total_tokens and reasoning_tokens on the OpenAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage(REASONING_USAGE)), { status: 200 });
    assertProviderTotals(
      await runWithRegistry(mount(), PRICING),
      { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 },
      { totalTokens: 25, reasoning: 3 },
    );
  });

  it('keeps the Responses total_tokens and reasoning_tokens on the xAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage(REASONING_USAGE)), { status: 200 });
    const result = (await mount({ model: priced(XAI, PRICING) }).run()) as UsageResult;
    assertProviderTotals(result, { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 }, { totalTokens: 25, reasoning: 3 });
  });

  it('clamps Responses reasoning_tokens above output_tokens to the output on the OpenAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage(REASONING_ABOVE_OUTPUT_USAGE)), { status: 200 });
    assertProviderTotals(
      await runWithRegistry(mount(), PRICING),
      { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 },
      { totalTokens: 25, reasoning: 7 },
    );
  });

  it('clamps Responses reasoning_tokens above output_tokens to the output on the xAI route', async () => {
    respond = () => new Response(sseText(responsesWithUsage(REASONING_ABOVE_OUTPUT_USAGE)), { status: 200 });
    const result = (await mount({ model: priced(XAI, PRICING) }).run()) as UsageResult;
    assertProviderTotals(result, { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 }, { totalTokens: 25, reasoning: 7 });
  });

  it('carries no usage on a search that fails with an HTTP error', async () => {
    respond = () => jsonError(500, 'server down');
    const error = await rejection(runWithRegistry(mount(), PRICING));
    assert.equal('usage' in error, false, 'the failed search carries usage');
  });
});
