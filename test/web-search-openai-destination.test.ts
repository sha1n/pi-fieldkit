import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { captureRegistrations, fakePi, rawSettings } from './helpers/fake-pi.ts';
import { keepEventLoopAlive } from './helpers/keep-alive.ts';

registerPiStubs();
keepEventLoopAlive();
const { default: webSearchExtension } = await import('../extensions/web-search/index.ts');
const { TURN_OFF_HINT, WebSearchError } = await import('../extensions/web-search/errors.ts');
const { DEFAULT_CONFIG } = await import('../extensions/web-search/config.ts');

// The OpenAI route sends the credential Pi resolves for its `openai` provider to OpenAI's own endpoint, and only when
// every base URL Pi reports for that route is OpenAI's: the provider's, the webSearch.model's, and the credential's.

type Notify = [message: string, level: string];
type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };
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
/** The parts of a Pi 1.8.0 `Provider` the OpenAI route reads. */
type Provider = { id: string; name: string; baseUrl?: string; auth: { oauth?: Record<string, unknown>; apiKey?: unknown } };
type CatalogModel = { id: string; baseUrl?: string };
type FetchCall = { url: string; authorization: string | null };

const OPENAI_BASE = 'https://api.openai.com/v1';
const OPENAI_URL = 'https://api.openai.com/v1/responses';
const GATEWAY = 'https://gateway.example/v1';
const KEY = 'sk-proj-destination-key-0123456789';

/** The fixed refusal; it names OpenAI's endpoint and never the configured one. */
const REFUSAL =
  "pi's `openai` provider or WebSearch's model does not point at https://api.openai.com/v1, so the OpenAI credential is not sent. " +
  "WebSearch's OpenAI route supports only OpenAI's own endpoint: remove the baseUrl override of the `openai` provider and its models. " +
  TURN_OFF_HINT;
const MESSAGE = `WebSearch failed (config): ${REFUSAL}`;

/** Pi 1.8.0's built-in `openai` provider (pi-ai `dist/providers/openai.js`). */
const BUILT_IN: Provider = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: OPENAI_BASE,
  auth: { apiKey: {}, oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true, loginLabel: 'Sign in with ChatGPT' } },
};
/** The built-in provider with a models.json `openai.baseUrl` override (pi-coding-agent `dist/core/provider-composer.js`). */
const withBase = (baseUrl: string | undefined): Provider => ({ ...BUILT_IN, baseUrl });
/** A models.json `oauth: "radius"` provider under the `openai` ID; Pi requires its baseUrl. */
const RADIUS: Provider = { id: 'openai', name: 'openai', baseUrl: GATEWAY, auth: { apiKey: {}, oauth: { name: 'openai' } } };
/** An extension's `registerProvider('openai', { baseUrl, oauth })`. */
const EXTENSION: Provider = { id: 'openai', name: 'OpenAI', baseUrl: GATEWAY, auth: { oauth: { name: 'OpenAI (ChatGPT subscription)' } } };

const API_KEY: Auth = { auth: { apiKey: KEY }, source: 'stored credential' };
const CHATGPT_LOGIN: Auth = { auth: { apiKey: KEY }, source: 'OAuth' };

function openAiSuccess(): Response {
  const events = [
    { type: 'response.created', response: {} },
    {
      type: 'response.output_item.done',
      item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer', annotations: [] }] },
    },
    { type: 'response.completed', response: { status: 'completed', output: [] } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200 });
}

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[];

beforeEach(() => {
  fetchCalls = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    fetchCalls.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') });
    return openAiSuccess();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

interface MountOptions {
  auth?: Auth;
  /** The registry's `openai` provider; `null` leaves `getProvider` off the registry. */
  provider?: Provider | undefined | null;
  /** The registry's `openai` catalog. */
  models?: CatalogModel[];
  settings?: Record<string, unknown>;
}

function mount(options: MountOptions = {}) {
  const state = { notifications: [] as Notify[], lookups: [] as string[], finds: [] as string[] };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool; command: Command }>();
  const { pi } = fakePi({
    getSettings: () => rawSettings(options.settings ?? {}),
    getActiveTools: () => ['read', 'WebSearch'],
    setActiveTools: () => {},
    ...registered.members,
    registerTool(definition) {
      tools.push(registered.tool(definition));
    },
  });
  webSearchExtension(pi);
  const auth = 'auth' in options ? options.auth : API_KEY;
  const provider = 'provider' in options ? options.provider : BUILT_IN;
  const modelRegistry: Record<string, unknown> = {
    getProviderAuth: async (name: string): Promise<Auth> => {
      state.lookups.push(name);
      return name === 'openai' ? auth : undefined;
    },
    find: (name: string, id: string) => {
      state.finds.push(`${name}/${id}`);
      return name === 'openai' ? options.models?.find((m) => m.id === id) : undefined;
    },
  };
  if (provider !== null) modelRegistry.getProvider = (name: string) => (name === 'openai' ? provider : undefined);
  const ctx = {
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry,
  };
  const command = registered.commands.get('websearch');
  assert.ok(command, '/websearch was not registered');
  assert.equal(tools.length, 1);
  const run = () => tools[0].execute('call-1', { query: 'q' }, undefined, undefined, ctx);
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

/** The search is refused with the fixed text, without a request and, unless `looked` is set, without resolving the credential. */
async function assertRefused(mounted: ReturnType<typeof mount>, looked = false) {
  const error = await rejection(mounted.run());
  assert.equal(fetchCalls.length, 0, `the credential was sent to ${fetchCalls[0]?.url}`);
  assert.equal(error.kind, 'config');
  assert.equal(error.message, MESSAGE);
  assert.deepEqual(mounted.state.lookups, looked ? ['openai'] : [], 'the refused credential was resolved');
}

async function assertSentToOpenAi(mounted: ReturnType<typeof mount>) {
  await mounted.run();
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, OPENAI_URL);
  assert.equal(fetchCalls[0].authorization, `Bearer ${KEY}`);
}

describe('WebSearch OpenAI route sends only to OpenAI endpoint: provider base URL', () => {
  it('refuses an API key when pi’s openai provider points at a gateway, without resolving it', async () => {
    await assertRefused(mount({ provider: withBase(GATEWAY) }));
  });

  for (const source of ['OPENAI_API_KEY', 'stored credential', 'configured API key', 'OAuth']) {
    it(`refuses a credential with source ${source} when pi’s openai provider points at a gateway`, async () => {
      await assertRefused(mount({ provider: withBase(GATEWAY), auth: { auth: { apiKey: KEY }, source } }));
    });
  }

  // Plain string equality after trailing slashes: no URL parsing, no case folding, no trimming.
  const REFUSED = [
    'https://gateway.example/v1/',
    'https://API.openai.com/v1',
    'https://api.openai.com/V1',
    'HTTPS://api.openai.com/v1',
    'https://api.openai.com',
    'https://api.openai.com/',
    'http://api.openai.com/v1',
    'https://api.openai.com:443/v1',
    'https://api.openai.com/v1/responses',
    'https://api.openai.com/v12',
    'https://api.openai.com/v1/.',
    'https://api.openai.com/v1?x=1',
    'https://api.openai.com/v1#',
    'https://api.openai.com.gateway.example/v1',
    'https://user@api.openai.com/v1',
    ' https://api.openai.com/v1',
    'https://api.openai.com/v1 ',
    'https://api.openai.com/v1\\',
    'https://api.openai.com/v1/ ',
    '',
  ];
  for (const baseUrl of REFUSED) {
    it(`refuses pi’s openai provider with base URL ${JSON.stringify(baseUrl)}`, async () => {
      await assertRefused(mount({ provider: withBase(baseUrl) }));
    });
  }

  for (const baseUrl of [OPENAI_BASE, `${OPENAI_BASE}/`, `${OPENAI_BASE}//`]) {
    it(`sends to OpenAI for pi’s openai provider with base URL ${baseUrl}`, async () => {
      await assertSentToOpenAi(mount({ provider: withBase(baseUrl) }));
    });
  }

  const UNKNOWN: { label: string; provider: Provider | undefined | null }[] = [
    { label: 'a provider without a base URL', provider: withBase(undefined) },
    { label: 'a registry that does not know the openai provider', provider: undefined },
    { label: 'a registry without getProvider', provider: null },
  ];
  for (const { label, provider } of UNKNOWN) {
    it(`refuses ${label}, without resolving the credential`, async () => {
      await assertRefused(mount({ provider }));
    });
  }

  it('refuses a Radius gateway configured under openai, without resolving the credential', async () => {
    await assertRefused(mount({ provider: RADIUS, auth: CHATGPT_LOGIN }));
  });

  for (const auth of [API_KEY, CHATGPT_LOGIN]) {
    it(`refuses an extension-registered openai provider with a gateway base URL and source ${auth?.source}`, async () => {
      await assertRefused(mount({ provider: EXTENSION, auth }));
    });
  }

  it('reports the refusal on /websearch test without resolving or sending the credential', async () => {
    const mounted = mount({ provider: withBase(GATEWAY) });
    await mounted.command.handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 0, `the credential was sent to ${fetchCalls[0]?.url}`);
    assert.deepEqual(mounted.state.lookups, []);
    assert.deepEqual(mounted.state.notifications, [[MESSAGE, 'error']]);
  });
});

describe('WebSearch OpenAI route sends only to OpenAI endpoint: webSearch.model base URL', () => {
  it('refuses the default webSearch.model with a gateway base URL, without resolving the credential', async () => {
    await assertRefused(mount({ models: [{ id: DEFAULT_CONFIG.model, baseUrl: GATEWAY }] }));
  });

  it('refuses a configured webSearch.model with a gateway base URL, without resolving the credential', async () => {
    const mounted = mount({
      settings: { webSearch: { model: 'gpt-gateway-1' } },
      models: [
        { id: DEFAULT_CONFIG.model, baseUrl: OPENAI_BASE },
        { id: 'gpt-gateway-1', baseUrl: GATEWAY },
      ],
    });
    await assertRefused(mounted);
  });

  for (const baseUrl of ['https://API.openai.com/v1', 'https://api.openai.com', 'http://api.openai.com/v1']) {
    it(`refuses the webSearch.model with base URL ${baseUrl}`, async () => {
      await assertRefused(mount({ models: [{ id: DEFAULT_CONFIG.model, baseUrl }] }));
    });
  }

  it('refuses a webSearch.model in the catalog without a base URL', async () => {
    await assertRefused(mount({ models: [{ id: DEFAULT_CONFIG.model }] }));
  });

  for (const baseUrl of [OPENAI_BASE, `${OPENAI_BASE}/`]) {
    it(`sends to OpenAI for a webSearch.model with base URL ${baseUrl}`, async () => {
      await assertSentToOpenAi(mount({ models: [{ id: DEFAULT_CONFIG.model, baseUrl }] }));
    });
  }

  it('reads only the configured webSearch.model', async () => {
    const mounted = mount({
      settings: { webSearch: { model: 'gpt-direct-1' } },
      models: [
        { id: DEFAULT_CONFIG.model, baseUrl: GATEWAY },
        { id: 'gpt-direct-1', baseUrl: OPENAI_BASE },
      ],
    });
    await assertSentToOpenAi(mounted);
  });

  it('sends to OpenAI when the webSearch.model is not in the catalog', async () => {
    await assertSentToOpenAi(mount({ models: [] }));
  });
});

describe('WebSearch OpenAI route sends only to OpenAI endpoint: credential base URL', () => {
  for (const baseUrl of [GATEWAY, 'https://API.openai.com/v1', 'https://api.openai.com', 'http://api.openai.com/v1', '']) {
    it(`refuses an API key whose credential base URL is ${JSON.stringify(baseUrl)}`, async () => {
      await assertRefused(mount({ auth: { ...API_KEY, auth: { apiKey: KEY, baseUrl } } }), true);
    });
  }

  it('refuses a ChatGPT login whose credential base URL is a gateway', async () => {
    await assertRefused(mount({ auth: { ...CHATGPT_LOGIN, auth: { apiKey: KEY, baseUrl: GATEWAY } } }), true);
  });

  for (const baseUrl of [OPENAI_BASE, `${OPENAI_BASE}/`, `${OPENAI_BASE}//`]) {
    it(`sends to OpenAI for a credential base URL ${baseUrl}`, async () => {
      await assertSentToOpenAi(mount({ auth: { ...API_KEY, auth: { apiKey: KEY, baseUrl } } }));
    });
  }
});

describe('WebSearch OpenAI route sends to OpenAI endpoint without an override', () => {
  it('sends an OPENAI_API_KEY to OpenAI', async () => {
    await assertSentToOpenAi(mount({ auth: { auth: { apiKey: KEY }, source: 'OPENAI_API_KEY' } }));
  });

  it('sends the ChatGPT login to OpenAI', async () => {
    await assertSentToOpenAi(mount({ auth: CHATGPT_LOGIN }));
  });
});
