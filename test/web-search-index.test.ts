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
type Tool = {
  name: string;
  label: string;
  annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean };
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
  parameters: {
    type: string;
    required: string[];
    properties: Record<string, { type: string; maxItems?: number; items?: { type: string } }>;
  };
  execute(
    toolCallId: string,
    params: { query: string; allowed_domains?: string[]; blocked_domains?: string[] },
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: unknown,
  ): Promise<ToolResult>;
};
type Command = {
  description: string;
  getArgumentCompletions(prefix: string): { value: string; label: string }[];
  handler(args: string, ctx: unknown): Promise<void>;
};
type Auth = { auth: { apiKey?: string; baseUrl?: string }; source?: string } | undefined;
type FetchCall = { url: string; init: RequestInit };

function sseResponse(events: { type: string }[]): Response {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200 });
}

const answerEvents = [
  { type: 'response.created', response: {} },
  {
    type: 'response.output_item.done',
    item: {
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', query: 'node latest', sources: [{ type: 'url', url: 'https://nodejs.org/b' }] },
    },
  },
  {
    type: 'response.output_item.done',
    item: {
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text: 'Node 26 is the latest.\nSecond line.',
          annotations: [{ type: 'url_citation', url: 'https://nodejs.org/a', title: 'Node.js Releases', start_index: 0, end_index: 4 }],
        },
      ],
    },
  },
  { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20 } } },
];

const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[];
let respond: (init: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  fetchCalls = [];
  respond = () => sseResponse(answerEvents);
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

/** Pi 1.8.0's built-in openai provider: its OAuth is the ChatGPT login (`test/web-search-pi-credential-sources.test.ts`). */
const CHATGPT_PROVIDER = {
  id: 'openai',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  auth: { oauth: { name: 'OpenAI (ChatGPT subscription)', isSubscription: true, loginLabel: 'Sign in with ChatGPT' } },
};

function mount(options: { settings?: unknown; activeTools?: string[]; auth?: Auth } = {}) {
  const state = {
    settings: options.settings ?? {},
    activeTools: options.activeTools ?? ['read', 'WebSearch'],
    setActiveToolsCalls: [] as string[][],
    auth: ('auth' in options ? options.auth : { auth: { apiKey: 'test-key-0123' }, source: 'OAuth' }) as Auth,
    authProviders: [] as string[],
    notifications: [] as Notify[],
  };
  const tools: Tool[] = [];
  const registered = captureRegistrations<{ tool: Tool; command: Command }>();
  const { pi, handlers, handler } = fakePi({
    getSettings: () => {
      if (state.settings instanceof Error) throw state.settings;
      return rawSettings(state.settings);
    },
    getActiveTools: () => [...state.activeTools],
    setActiveTools: (names: string[]) => {
      state.setActiveToolsCalls.push(names);
      state.activeTools = [...names];
    },
    ...registered.members,
    registerTool(definition) {
      tools.push(registered.tool(definition));
    },
  });
  webSearchExtension(pi);
  const ctx = {
    ui: { notify: (message: string, level: string) => state.notifications.push([message, level]) },
    modelRegistry: {
      getProviderAuth: async (provider: string) => {
        state.authProviders.push(provider);
        return state.auth;
      },
      getProvider: (provider: string) => (provider === 'openai' ? CHATGPT_PROVIDER : undefined),
    },
  };
  return { state, tools, commands: registered.commands, handlers, handler, ctx };
}

function toolOf(mounted: ReturnType<typeof mount>): Tool {
  assert.equal(mounted.tools.length, 1);
  return mounted.tools[0];
}

function commandOf(mounted: ReturnType<typeof mount>): Command {
  const command = mounted.commands.get('websearch');
  assert.ok(command, '/websearch was not registered');
  return command;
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

function requestBody(call: FetchCall): Record<string, any> {
  return JSON.parse(String(call.init.body)) as Record<string, any>;
}

describe('web-search extension registration', () => {
  it('registers only the WebSearch tool, the /websearch command and a session_start handler', () => {
    const mounted = mount();
    assert.deepEqual(
      mounted.tools.map((t) => t.name),
      ['WebSearch'],
    );
    assert.deepEqual([...mounted.commands.keys()], ['websearch']);
    assert.deepEqual([...mounted.handlers.keys()], ['session_start']);
  });

  it('describes the WebSearch tool with a label, prompt snippet and guidelines', () => {
    const tool = toolOf(mount());
    assert.equal(tool.label, 'Web Search');
    assert.match(tool.description, /allowed_domains/);
    assert.match(tool.promptSnippet, /Search the web/);
    assert.ok(tool.promptGuidelines.length >= 1);
    assert.ok(tool.promptGuidelines.every((g) => g.includes('WebSearch')));
  });

  it('annotates the WebSearch tool as read-only and open-world', () => {
    assert.deepEqual(toolOf(mount()).annotations, { readOnlyHint: true, openWorldHint: true });
  });

  it('requires query and accepts optional allowed_domains and blocked_domains string arrays capped at 100', () => {
    const { parameters } = toolOf(mount());
    assert.equal(parameters.type, 'object');
    assert.deepEqual(parameters.required, ['query']);
    assert.deepEqual(Object.keys(parameters.properties), ['query', 'allowed_domains', 'blocked_domains']);
    assert.equal(parameters.properties.query.type, 'string');
    for (const key of ['allowed_domains', 'blocked_domains']) {
      const prop = parameters.properties[key];
      assert.equal(prop.type, 'array');
      assert.equal(prop.items?.type, 'string');
      assert.equal(prop.maxItems, 100);
    }
  });

  it('completes /websearch arguments by prefix', () => {
    const command = commandOf(mount());
    assert.deepEqual(
      command.getArgumentCompletions('').map((c) => c.value),
      ['on', 'off', 'status', 'test'],
    );
    assert.deepEqual(command.getArgumentCompletions('o'), [
      { value: 'on', label: 'on' },
      { value: 'off', label: 'off' },
    ]);
    assert.deepEqual(command.getArgumentCompletions('x'), []);
  });
});

describe('WebSearch tool execute', () => {
  it('posts the query with the OpenAI credential and returns the formatted answer with details', async () => {
    const mounted = mount({ auth: { auth: { apiKey: 'test-key-0123', baseUrl: 'https://api.openai.com/v1/' } } });
    const updates: unknown[] = [];
    const result = await toolOf(mounted).execute('call-1', { query: 'latest node?' }, undefined, (u) => updates.push(u), mounted.ctx);

    assert.deepEqual(mounted.state.authProviders, ['openai']);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, 'https://api.openai.com/v1/responses');
    assert.equal((fetchCalls[0].init.headers as Record<string, string>).authorization, 'Bearer test-key-0123');
    assert.deepEqual(requestBody(fetchCalls[0]).input, [{ role: 'user', content: 'latest node?' }]);

    assert.deepEqual(updates, [{ content: [{ type: 'text', text: 'Searching: latest node?' }], details: undefined }]);
    assert.deepEqual(result.content, [
      {
        type: 'text',
        text: 'Node 26 is the latest.\nSecond line.\n\nSources:\n1. Node.js Releases - https://nodejs.org/a\n2. https://nodejs.org/b',
      },
    ]);
    const { durationMs, ...details } = result.details;
    assert.equal(typeof durationMs, 'number');
    assert.ok((durationMs as number) >= 0);
    assert.deepEqual(details, {
      model: DEFAULT_CONFIG.model,
      queries: ['node latest'],
      sources: ['https://nodejs.org/b', 'https://nodejs.org/a'],
      citations: [{ title: 'Node.js Releases', url: 'https://nodejs.org/a' }],
      usage: { input: 100, output: 20 },
    });
    assert.deepEqual(mounted.state.notifications, []);
  });

  it('works without an onUpdate callback', async () => {
    const mounted = mount();
    const result = await toolOf(mounted).execute('call-1', { query: 'q' }, undefined, undefined, mounted.ctx);
    assert.match(result.content[0].text, /^Node 26 is the latest\./);
  });

  it('passes allowed_domains and blocked_domains through as search filters', async () => {
    const mounted = mount();
    const tool = toolOf(mounted);
    await tool.execute('c1', { query: 'q', allowed_domains: ['nodejs.org'] }, undefined, undefined, mounted.ctx);
    await tool.execute('c2', { query: 'q', blocked_domains: ['example.com'] }, undefined, undefined, mounted.ctx);
    assert.deepEqual(requestBody(fetchCalls[0]).tools[0].filters, { allowed_domains: ['nodejs.org'] });
    assert.deepEqual(requestBody(fetchCalls[1]).tools[0].filters, { blocked_domains: ['example.com'] });
  });

  it('reads the webSearch settings on each call', async () => {
    const mounted = mount({ settings: { webSearch: { model: 'm-custom', effort: 'high', contextSize: 'low' } } });
    const tool = toolOf(mounted);
    const result = await tool.execute('c1', { query: 'q' }, undefined, undefined, mounted.ctx);
    const body = requestBody(fetchCalls[0]);
    assert.equal(body.model, 'm-custom');
    assert.deepEqual(body.reasoning, { effort: 'high' });
    assert.equal(body.tools[0].search_context_size, 'low');
    assert.equal(result.details.model, 'm-custom');

    mounted.state.settings = { webSearch: { model: 'm-next' } };
    await tool.execute('c2', { query: 'q' }, undefined, undefined, mounted.ctx);
    assert.equal(requestBody(fetchCalls[1]).model, 'm-next');
  });

  it('throws an auth error and notifies the user when no OpenAI credential is available', async () => {
    const mounted = mount({ auth: undefined });
    const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
    assert.equal(error.kind, 'auth');
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  });

  it('throws a config error and notifies the user when the settings are invalid', async () => {
    const mounted = mount({ settings: { webSearch: { bogus: true } } });
    const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
    assert.equal(error.kind, 'config');
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  });

  it('throws a contract error and notifies the user when the response stream is malformed', async () => {
    respond = () => sseResponse([{ type: 'response.created' }]);
    const mounted = mount();
    const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
    assert.equal(error.kind, 'contract');
    assert.deepEqual(mounted.state.notifications, [[error.message, 'error']]);
  });

  it('throws without notifying when OpenAI is unavailable', async () => {
    respond = () => new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
    const mounted = mount();
    const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
    assert.equal(error.kind, 'unavailable');
    assert.deepEqual(mounted.state.notifications, []);
  });

  it('throws an input error without notifying when the query is blank', async () => {
    const mounted = mount();
    const error = await rejection(toolOf(mounted).execute('c', { query: '   ' }, undefined, undefined, mounted.ctx));
    assert.equal(error.kind, 'input');
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, []);
  });

  it('forwards the abort signal and reports cancellation without notifying', async () => {
    const mounted = mount();
    const controller = new AbortController();
    respond = (init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        controller.abort();
      });
    const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, controller.signal, undefined, mounted.ctx));
    assert.equal(error.kind, 'aborted');
    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(mounted.state.notifications, []);
  });

  describe('credential resolution', () => {
    const authDelayMs = 600;

    function slowAuth(mounted: ReturnType<typeof mount>) {
      mounted.ctx.modelRegistry.getProviderAuth = async (provider: string) => {
        mounted.state.authProviders.push(provider);
        await new Promise((resolve) => setTimeout(resolve, authDelayMs));
        return mounted.state.auth;
      };
    }

    it('counts a slow credential lookup against the configured timeout', async () => {
      const mounted = mount({ settings: { webSearch: { timeoutSeconds: 0.1 } } });
      slowAuth(mounted);
      const started = Date.now();
      const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
      const elapsed = Date.now() - started;
      assert.equal(error.kind, 'timeout');
      assert.ok(elapsed < authDelayMs - 100, `took ${elapsed}ms; the deadline must include the credential lookup`);
      assert.equal(fetchCalls.length, 0);
    });

    it('honours cancellation while the credential lookup is pending', async () => {
      const mounted = mount();
      slowAuth(mounted);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      const started = Date.now();
      const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, controller.signal, undefined, mounted.ctx));
      const elapsed = Date.now() - started;
      assert.equal(error.kind, 'aborted');
      assert.ok(elapsed < authDelayMs - 100, `took ${elapsed}ms; cancellation must not wait for the credential lookup`);
      assert.equal(fetchCalls.length, 0);
      assert.deepEqual(mounted.state.notifications, []);
    });
  });
});

describe('web-search session_start', () => {
  it('deactivates WebSearch when settings disable it, keeping the other tools', async () => {
    const mounted = mount({ settings: { webSearch: { enabled: false } }, activeTools: ['read', 'WebSearch', 'bash'] });
    await mounted.handler('session_start')!({ type: 'session_start' }, mounted.ctx);
    assert.deepEqual(mounted.state.setActiveToolsCalls, [['read', 'bash']]);
  });

  it('leaves the active tools untouched when WebSearch is enabled', async () => {
    const mounted = mount();
    await mounted.handler('session_start')!({ type: 'session_start' }, mounted.ctx);
    assert.deepEqual(mounted.state.setActiveToolsCalls, []);
    assert.deepEqual(mounted.state.notifications, []);
  });

  it('notifies a config error instead of throwing when the settings are invalid', async () => {
    const mounted = mount({ settings: { webSearch: 'yes' } });
    await mounted.handler('session_start')!({ type: 'session_start' }, mounted.ctx);
    assert.deepEqual(mounted.state.setActiveToolsCalls, []);
    assert.deepEqual(mounted.state.notifications, [['WebSearch failed (config): Setting webSearch must be an object.', 'error']]);
  });

  it('silently swallows a non-WebSearchError thrown while reading settings', async () => {
    const mounted = mount({ settings: new Error('settings unavailable') });
    await mounted.handler('session_start')!({ type: 'session_start' }, mounted.ctx);
    assert.deepEqual(mounted.state.setActiveToolsCalls, []);
    assert.deepEqual(mounted.state.notifications, []);
  });
});

describe('/websearch command', () => {
  it('turns WebSearch on and off for the session', async () => {
    const mounted = mount({ activeTools: ['read'] });
    const command = commandOf(mounted);

    await command.handler('on', mounted.ctx);
    assert.deepEqual(mounted.state.activeTools, ['read', 'WebSearch']);
    await command.handler(' on ', mounted.ctx);
    assert.deepEqual(mounted.state.activeTools, ['read', 'WebSearch']);
    await command.handler('off', mounted.ctx);
    assert.deepEqual(mounted.state.activeTools, ['read']);

    assert.deepEqual(mounted.state.notifications, [
      ['WebSearch is on for this session.', 'info'],
      ['WebSearch is on for this session.', 'info'],
      ['WebSearch is off for this session.', 'info'],
    ]);
  });

  it('reports status by default with settings and credential source', async () => {
    const mounted = mount({ settings: { webSearch: { model: 'm1', timeoutSeconds: 30 } } });
    await commandOf(mounted).handler('', mounted.ctx);
    assert.deepEqual(mounted.state.authProviders, ['openai']);
    const [[message, level], ...rest] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.deepEqual(rest, []);
    assert.ok(
      message.startsWith(
        'WebSearch is on in this session. enabled in settings: true, model: m1, effort: low, contextSize: medium, timeoutSeconds: 30, provider: auto',
      ),
      message,
    );
    assert.ok(message.includes('route: openai (m1)'), message);
    assert.ok(message.endsWith('OpenAI credential: OAuth.'), message);
  });

  it('reports status as off with a missing credential', async () => {
    const mounted = mount({ activeTools: ['read'], auth: undefined });
    await commandOf(mounted).handler('status', mounted.ctx);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.match(message, /^WebSearch is off in this session\. /);
    assert.match(message, /OpenAI credential: missing \(run \/login\)\.$/);
  });

  it('reports a present credential without a source as present', async () => {
    const mounted = mount({ auth: { auth: { apiKey: 'test-key-0123' } } });
    await commandOf(mounted).handler('status', mounted.ctx);
    assert.match(mounted.state.notifications[0][0], /OpenAI credential: present\.$/);
  });

  it('reports the config error in place of the settings when they are invalid', async () => {
    const mounted = mount({ settings: { webSearch: { timeoutSeconds: -1 } } });
    await commandOf(mounted).handler('status', mounted.ctx);
    const [[message, level], ...rest] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.deepEqual(rest, []);
    assert.ok(
      message.startsWith(
        'WebSearch is on in this session. WebSearch failed (config): Setting webSearch.timeoutSeconds must be a positive number of at most 600.',
      ),
      message,
    );
    assert.ok(message.endsWith('OpenAI credential: OAuth.'), message);
  });

  it('runs a smoke search on test and reports the model, source count and first answer line', async () => {
    const mounted = mount();
    await commandOf(mounted).handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 1);
    assert.match(requestBody(fetchCalls[0]).input[0].content, /latest stable release of Node\.js/);
    const [[message, level]] = mounted.state.notifications;
    assert.equal(level, 'info');
    assert.match(message, new RegExp(`^WebSearch works: ${DEFAULT_CONFIG.model}, \\d+\\.\\ds, 2 sources\\. Node 26 is the latest\\.$`));
  });

  it('reports a failed smoke search as an error notification without throwing', async () => {
    const mounted = mount({ auth: undefined });
    await commandOf(mounted).handler('test', mounted.ctx);
    assert.equal(fetchCalls.length, 0);
    assert.deepEqual(mounted.state.notifications, [
      ['WebSearch failed (auth): No OpenAI credential. Run /login and choose OpenAI (Sign in with ChatGPT).', 'error'],
    ]);
  });

  it('shows usage for an unknown action', async () => {
    const mounted = mount();
    await commandOf(mounted).handler('nope', mounted.ctx);
    assert.deepEqual(mounted.state.setActiveToolsCalls, []);
    assert.deepEqual(mounted.state.notifications, [['Usage: /websearch on | off | status | test', 'warning']]);
  });
});

describe('web-search credential lookup failures', () => {
  for (const [label, failing] of [
    ['rejects', (error: Error) => async () => Promise.reject(error)],
    [
      'throws synchronously',
      (error: Error) => () => {
        throw error;
      },
    ],
  ] as const) {
    it(`classifies a lookup that ${label} as an auth error without the lookup's text`, async () => {
      const mounted = mount();
      mounted.ctx.modelRegistry.getProviderAuth = failing(new Error('registry broken'));
      const error = await rejection(toolOf(mounted).execute('c', { query: 'q' }, undefined, undefined, mounted.ctx));
      assert.equal(error.kind, 'auth');
      assert.ok(!error.message.includes('registry broken'), error.message);
      assert.equal(fetchCalls.length, 0);
      for (const [message] of mounted.state.notifications) assert.ok(!message.includes('registry broken'), message);
    });

    it(`reports a lookup that ${label} on /websearch test with a fixed auth message`, async () => {
      const mounted = mount();
      mounted.ctx.modelRegistry.getProviderAuth = failing(new Error('registry broken'));
      await commandOf(mounted).handler('test', mounted.ctx);
      assert.equal(mounted.state.notifications.length, 1);
      const [message, level] = mounted.state.notifications[0];
      assert.equal(level, 'error');
      assert.match(message, /^WebSearch failed \(auth\): /);
      assert.ok(!message.includes('registry broken'), message);
    });
  }
});

describe('WebSearch bounded details', () => {
  // Fixed ceiling for the serialized details kept in session state.
  const DETAILS_CEILING_BYTES = 8 * 1024;

  function largeResultEvents() {
    const searches = Array.from({ length: 60 }, (_, i) => ({
      type: 'response.output_item.done',
      item: {
        type: 'web_search_call',
        status: 'completed',
        action: {
          type: 'search',
          query: `q${i} ${'w'.repeat(300)}`,
          sources: Array.from({ length: 5 }, (_, j) => ({ type: 'url', url: `https://s${i}-${j}.example/${'p'.repeat(300)}` })),
        },
      },
    }));
    const annotations = Array.from({ length: 60 }, (_, i) => ({
      type: 'url_citation',
      url: `https://c${i}.example/${'x'.repeat(500)}`,
      title: `Title ${i} ${'t'.repeat(2000)}`,
      start_index: 0,
      end_index: 1,
    }));
    return [
      { type: 'response.created', response: {} },
      ...searches,
      {
        type: 'response.output_item.done',
        item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A'.repeat(50_000), annotations }] },
      },
      { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 2 } } },
    ];
  }

  it('keeps the details fields but caps their counts and serialized size', async () => {
    respond = () => sseResponse(largeResultEvents());
    const mounted = mount();
    const result = await toolOf(mounted).execute('c1', { query: 'q' }, undefined, undefined, mounted.ctx);
    const details = result.details as {
      model: string;
      queries: string[];
      sources: string[];
      citations: { title: string; url: string }[];
      usage: unknown;
      durationMs: number;
    };

    assert.deepEqual(Object.keys(details).sort(), ['citations', 'durationMs', 'model', 'queries', 'sources', 'usage']);
    assert.equal(details.model, DEFAULT_CONFIG.model);
    assert.deepEqual(details.usage, { input: 1, output: 2 });
    assert.ok(details.queries.length >= 1 && details.queries.length <= 20, `queries: ${details.queries.length}`);
    assert.ok(details.sources.length >= 1 && details.sources.length <= 20, `sources: ${details.sources.length}`);
    assert.ok(details.citations.length >= 1 && details.citations.length <= 20, `citations: ${details.citations.length}`);
    for (const c of details.citations) assert.deepEqual(Object.keys(c).sort(), ['title', 'url']);
    assert.ok(details.queries[0].startsWith('q0 '));
    assert.ok(details.citations[0].url.startsWith('https://c0.example/'));
    const size = Buffer.byteLength(JSON.stringify(details), 'utf8');
    assert.ok(size <= DETAILS_CEILING_BYTES, `details serialize to ${size} bytes`);
  });
});

describe('WebSearch guidance', () => {
  // Pre-fix measurement: description + parameter descriptions + snippet + guidelines, in UTF-8 bytes.
  const GUIDANCE_BASELINE_BYTES = 964;

  function guidanceFields(tool: Tool): { field: string; text: string }[] {
    const params = tool.parameters.properties as Record<string, { description?: string }>;
    return [
      { field: 'description', text: tool.description },
      ...Object.entries(params).map(([name, p]) => ({ field: `parameter ${name}`, text: p.description ?? '' })),
      { field: 'promptSnippet', text: tool.promptSnippet },
      ...tool.promptGuidelines.map((text, i) => ({ field: `promptGuidelines[${i}]`, text })),
    ];
  }

  it('states each piece of guidance in exactly one place', () => {
    const fields = guidanceFields(toolOf(mount()));
    const topics: Record<string, RegExp> = {
      'what the tool does': /search(es)? the web/i,
      'when to use it': /training data/i,
      'how to phrase the query': /self-contained|full question/i,
      'one question per call': /unrelated/i,
      'citing sources': /\bcit(e|ed|es|ing|ation)\b/i,
      'domain filters are exclusive': /not both/i,
      'subdomains are included': /subdomain/i,
    };
    for (const [topic, pattern] of Object.entries(topics)) {
      const holders = fields.filter((f) => pattern.test(f.text)).map((f) => f.field);
      assert.equal(holders.length, 1, `"${topic}" appears in ${holders.length} places: ${holders.join(', ')}`);
    }
  });

  it('repeats no guidance sentence', () => {
    const seen = new Map<string, string>();
    for (const { field, text } of guidanceFields(toolOf(mount()))) {
      for (const sentence of text.split(/(?<=[.;!?])\s+/)) {
        const key = sentence
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();
        if (!key) continue;
        assert.ok(!seen.has(key), `"${sentence}" is in both ${seen.get(key)} and ${field}`);
        seen.set(key, field);
      }
    }
  });

  it('costs fewer bytes than before', () => {
    const total = guidanceFields(toolOf(mount())).reduce((sum, f) => sum + Buffer.byteLength(f.text, 'utf8'), 0);
    assert.ok(total < GUIDANCE_BASELINE_BYTES, `guidance is ${total} bytes`);
  });
});
