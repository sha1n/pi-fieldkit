import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveCliModel } from '@earendil-works/pi-coding-agent';

// Pins how the installed Pi resolves the `--provider <p> --model <p>/<id>` pair that subagents launch a
// validated `Agent` model with. A Pi upgrade that changes these outcomes breaks that launch contract.

type ModelRuntime = Parameters<typeof resolveCliModel>[0]['modelRuntime'];

const model = (provider: string, id: string) => ({
  provider,
  id,
  name: id,
  api: 'openai-completions',
  baseUrl: 'http://localhost',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000,
  maxTokens: 100,
});

/** Every provider is authenticated: the split is chosen by the flags alone. */
const runtime = (...models: Array<ReturnType<typeof model>>) =>
  ({ getModels: () => models, hasConfiguredAuth: () => true }) as unknown as ModelRuntime;

function selected(options: Omit<Parameters<typeof resolveCliModel>[0], 'modelRuntime'>, modelRuntime: ModelRuntime) {
  const result = resolveCliModel({ ...options, modelRuntime });
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.warning, undefined, result.warning);
  return `${result.model?.provider} :: ${result.model?.id}`;
}

describe('installed Pi resolveCliModel with a provider constraint', () => {
  it('selects the shorter provider for p/x/y even when a provider p/x exists', () => {
    const catalog = runtime(model('p', 'x/y'), model('p/x', 'z'));
    assert.equal(selected({ cliProvider: 'p', cliModel: 'p/x/y' }, catalog), 'p :: x/y');
  });

  it('keeps an id that repeats the provider prefix', () => {
    const catalog = runtime(model('or', 'free'), model('or', 'or/free'));
    assert.equal(selected({ cliProvider: 'or', cliModel: 'or/or/free' }, catalog), 'or :: or/free');
  });

  it('keeps an id ending in a thinking level when --thinking is explicit', () => {
    const catalog = runtime(model('or', 'm'), model('or', 'm:high'));
    assert.equal(selected({ cliProvider: 'or', cliModel: 'or/m:high', cliThinking: 'low' }, catalog), 'or :: m:high');
  });

  it('matches provider and id case-insensitively and selects the first catalog entry of a case collision', () => {
    const catalog = runtime(model('p', 'foo'), model('p', 'Foo'));
    assert.equal(selected({ cliProvider: 'p', cliModel: 'p/Foo' }, catalog), 'p :: foo');
    assert.equal(selected({ cliProvider: 'P', cliModel: 'P/Foo' }, catalog), 'p :: foo');
  });

  it('selects the first catalog provider of providers that differ only in case', () => {
    const catalog = runtime(model('p', 'foo'), model('P', 'foo'));
    assert.equal(selected({ cliProvider: 'P', cliModel: 'P/foo' }, catalog), 'p :: foo');
  });

  it('trims the model reference, so an id with surrounding whitespace launches as its trimmed twin', () => {
    for (const catalog of [
      runtime(model('p', 'example '), model('p', 'example')),
      runtime(model('p', 'example'), model('p', 'example ')),
    ]) {
      assert.equal(selected({ cliProvider: 'p', cliModel: 'p/example ' }, catalog), 'p :: example');
    }
    assert.equal(selected({ cliProvider: 'p', cliModel: 'p/ foo' }, runtime(model('p', ' foo'), model('p', 'foo'))), 'p :: foo');
  });

  it('compares catalog ids untrimmed, so a clean id launches as named next to a padded sibling', () => {
    for (const padded of ['example ', 'Example\t', ' example']) {
      for (const catalog of [runtime(model('p', padded), model('p', 'example')), runtime(model('p', 'example'), model('p', padded))]) {
        assert.equal(selected({ cliProvider: 'p', cliModel: 'p/example' }, catalog), 'p :: example');
      }
    }
  });

  it('selects a case-colliding catalog provider without credentials over the authenticated one', () => {
    const onlyUpperAuth = (...models: Array<ReturnType<typeof model>>) =>
      ({ getModels: () => models, hasConfiguredAuth: (provider: string) => provider === 'P' }) as unknown as ModelRuntime;
    assert.equal(selected({ cliProvider: 'P', cliModel: 'P/Foo' }, onlyUpperAuth(model('p', 'foo'), model('P', 'Foo'))), 'p :: foo');
    const fallback = resolveCliModel({
      cliProvider: 'P',
      cliModel: 'P/Foo',
      modelRuntime: onlyUpperAuth(model('p', 'other'), model('P', 'Foo')),
    });
    assert.equal(`${fallback.model?.provider} :: ${fallback.model?.id}`, 'p :: Foo');
  });
});
