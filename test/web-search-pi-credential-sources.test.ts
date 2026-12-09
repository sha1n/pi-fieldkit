import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';

// Pins what the installed Pi reports for an `openai` credential. WebSearch sends an `openai` credential to OpenAI
// without checking its issuer only for these API-key sources, and sends any other credential only when the provider's
// OAuth is the built-in ChatGPT login. A Pi upgrade that renames any of them breaks that gate.

const CHATGPT_LOGIN_LABEL = 'Sign in with ChatGPT';
const API_KEY_SOURCES = { env: 'OPENAI_API_KEY', stored: 'stored credential', configured: 'configured API key' };

const dir = mkdtempSync(join(tmpdir(), 'pi-credential-sources-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
async function registry(credentials: Record<string, object>, models: object = { providers: {} }): Promise<ModelRegistry> {
  const store = new InMemoryCredentialStore();
  for (const [provider, credential] of Object.entries(credentials)) await store.modify(provider, async () => credential as never);
  const modelsPath = join(dir, `models-${++files}.json`);
  writeFileSync(modelsPath, JSON.stringify(models));
  const runtime = await ModelRuntime.create({
    credentials: store,
    modelsPath,
    modelsStorePath: join(dir, `models-store-${files}.json`),
    refreshOnCreate: false,
  });
  return new ModelRegistry(runtime);
}

/** Runs `fn` with `OPENAI_API_KEY` set to `value`, or unset when `value` is undefined. */
async function withOpenAiEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const saved = process.env.OPENAI_API_KEY;
  if (value === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
  }
}

const OAUTH = { type: 'oauth', access: 'chatgpt-access-token', refresh: 'refresh-token', expires: Date.now() + 3_600_000 };

describe('installed Pi openai credential provenance', () => {
  it('gives the built-in openai provider the ChatGPT login label', async () => {
    const r = await registry({});
    const oauth = r.getProvider('openai')?.auth.oauth as { loginLabel?: unknown } | undefined;
    assert.equal(oauth?.loginLabel, CHATGPT_LOGIN_LABEL);
  });

  it('resolves a stored openai OAuth credential with source OAuth', async () => {
    const auth = await withOpenAiEnv(undefined, async () => (await registry({ openai: OAUTH })).getProviderAuth('openai'));
    assert.equal(auth?.source, 'OAuth');
    assert.equal(auth?.auth.apiKey, OAUTH.access);
  });

  it('gives a Radius gateway configured under openai no ChatGPT login label', async () => {
    const r = await registry(
      {},
      { providers: { openai: { oauth: 'radius', baseUrl: 'https://gateway.example/v1', name: 'OpenAI (ChatGPT subscription)' } } },
    );
    const oauth = r.getProvider('openai')?.auth.oauth as { loginLabel?: unknown } | undefined;
    assert.ok(oauth, 'the Radius provider has an OAuth login');
    assert.notEqual(oauth.loginLabel, CHATGPT_LOGIN_LABEL);
  });

  it(`reports an OPENAI_API_KEY environment key as ${API_KEY_SOURCES.env}`, async () => {
    const auth = await withOpenAiEnv('sk-env-key-0123', async () => (await registry({})).getProviderAuth('openai'));
    assert.equal(auth?.source, API_KEY_SOURCES.env);
  });

  it(`reports a stored openai API key as ${API_KEY_SOURCES.stored}`, async () => {
    const auth = await withOpenAiEnv(undefined, async () =>
      (await registry({ openai: { type: 'api_key', key: 'sk-stored-key-0123' } })).getProviderAuth('openai'),
    );
    assert.equal(auth?.source, API_KEY_SOURCES.stored);
  });

  it(`reports an API key configured in models.json as ${API_KEY_SOURCES.configured}`, async () => {
    const models = {
      providers: {
        acme: {
          baseUrl: 'https://acme.example/v1',
          api: 'openai-responses',
          apiKey: 'sk-configured-key-0123',
          models: [{ id: 'acme-1' }],
        },
      },
    };
    const auth = await (await registry({}, models)).getProviderAuth('acme');
    assert.equal(auth?.source, API_KEY_SOURCES.configured);
  });
});

// Pins the base URLs the installed Pi reports for the `openai` provider. WebSearch's OpenAI route sends the credential
// only when the provider's, the webSearch.model's and the credential's base URLs are OpenAI's own endpoint.

const OPENAI_BASE = 'https://api.openai.com/v1';
const GATEWAY = 'https://gateway.example/v1';

describe('installed Pi openai base URLs', () => {
  it(`gives the built-in openai provider the base URL ${OPENAI_BASE}`, async () => {
    assert.equal((await registry({})).getProvider('openai')?.baseUrl, OPENAI_BASE);
  });

  it('gives the built-in openai models the base URL of the provider', async () => {
    const models = (await registry({})).getProvider('openai')?.getModels() ?? [];
    assert.ok(models.length > 0, 'the built-in openai provider has no models');
    for (const model of models) assert.equal(model.baseUrl, OPENAI_BASE, model.id);
  });

  it('reports a models.json openai baseUrl override as the provider base URL, and its API key as a stored credential', async () => {
    const r = await withOpenAiEnv(undefined, () =>
      registry({}, { providers: { openai: { baseUrl: GATEWAY, apiKey: 'sk-gateway-key-0123' } } }),
    );
    assert.equal(r.getProvider('openai')?.baseUrl, GATEWAY);
    const auth = await withOpenAiEnv(undefined, () => r.getProviderAuth('openai'));
    assert.equal(auth?.source, API_KEY_SOURCES.stored);
    assert.equal(auth?.auth.baseUrl, undefined);
  });

  it('reports a models.json openai model baseUrl on the model, not the provider', async () => {
    const id = (await registry({})).getProvider('openai')?.getModels()[0]?.id;
    assert.ok(id, 'the built-in openai provider has no models');
    const r = await registry({}, { providers: { openai: { models: [{ id, baseUrl: GATEWAY }] } } });
    assert.equal(r.find('openai', id)?.baseUrl, GATEWAY);
    assert.equal(r.getProvider('openai')?.baseUrl, OPENAI_BASE);
  });

  it('gives a Radius gateway configured under openai its configured base URL', async () => {
    const r = await registry({}, { providers: { openai: { oauth: 'radius', baseUrl: GATEWAY } } });
    assert.equal(r.getProvider('openai')?.baseUrl, GATEWAY);
  });

  it('resolves a stored openai API key and the ChatGPT login without a credential base URL', async () => {
    for (const credential of [{ type: 'api_key', key: 'sk-stored-key-0123' }, OAUTH]) {
      const auth = await withOpenAiEnv(undefined, async () => (await registry({ openai: credential })).getProviderAuth('openai'));
      assert.ok(auth?.auth.apiKey, 'no credential resolved');
      assert.equal(auth.auth.baseUrl, undefined);
    }
  });
});
