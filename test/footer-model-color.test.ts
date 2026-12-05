import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, describe, it, mock } from 'node:test';
import { plainTheme, registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { fakeEvents, fakePi } from './helpers/fake-pi.ts';
import { AGENT_ROWS_SOURCE } from '../lib/agent-rows.ts';

registerPiStubs();
const { default: footer } = await import('../extensions/footer/index.ts');

type FooterComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, data: unknown) => FooterComponent;

const palette = ['mdLink', 'accent', 'thinkingMedium', 'thinkingHigh'];
const tokenTheme = { ...plainTheme, fg: (token: string, text: string) => `<${token}>${text}</>` };

async function mountFooter(model: { provider: string; id: string; name: string }, runModels: string[] = []) {
  const { pi, handler } = fakePi({
    events: fakeEvents(),
    exec: () => Promise.resolve({ code: 1, stdout: '', stderr: '', killed: false, truncated: false }),
    getThinkingLevel: () => 'off',
  });
  footer(pi);

  let factory: FooterFactory | undefined;
  const ctx = {
    hasUI: true,
    mode: 'tui',
    model: { ...model, contextWindow: 200_000, reasoning: false },
    getContextUsage: () => undefined,
    modelRegistry: { isUsingOAuth: () => false },
    sessionManager: {
      getCwd: () => '/tmp/project',
      getLeafId: () => null,
      getEntryCount: () => 0,
      getEntries: () => [],
      getBranch: () => [],
      getSessionName: () => undefined,
    },
    ui: {
      setFooter(f: FooterFactory) {
        factory = f;
      },
    },
  };
  await handler('session_start')!({ type: 'session_start' }, ctx);
  assert.ok(factory, 'footer factory was not registered');

  const data = {
    onBranchChange: () => () => {},
    getExtensionStatuses: () => new Map<string, string>(),
    getGitBranch: () => null,
    getAvailableProviderCount: () => 1,
  };
  const component = factory({ requestRender() {} }, tokenTheme, data);
  if (runModels.length) {
    const rows = runModels.map((runModel) => ({ mark: '●', type: 'explore', description: 'd', status: 's', model: runModel }));
    pi.events.emit(AGENT_ROWS_SOURCE, { rows: () => ({ rows, hidden: 0 }) });
  }
  return () => component.render(400).join('\n');
}

// The pi-tui stub counts colour markers as cells, so the right-aligned model span loses
// its tail to truncation; a long id keeps the opening colour marker and a visible prefix.
const longId = (tag: string) => `model-${tag}-${'x'.repeat(60)}`;

describe('footer model colour', () => {
  const spawners = ['execFileSync', 'execSync', 'spawnSync', 'execFile', 'exec', 'spawn', 'fork'] as const;
  const calls: string[] = [];

  before(() => {
    for (const fn of spawners) {
      mock.method(childProcess, fn, (..._args: unknown[]) => {
        calls.push(fn);
        throw new Error(`child_process.${fn} called on the footer render path`);
      });
    }
    syncBuiltinESMExports();
  });

  after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });

  it('spawns no child process when rendering a model for the first time', async () => {
    calls.length = 0;
    const render = await mountFooter({ provider: 'test', id: longId('spawn'), name: 'Spawn Check Model' });

    render();
    render();

    assert.deepEqual(calls, []);
  });

  // Palette index is POSIX `printf %s "<name>" | cksum` modulo the palette size.
  const expected: [string, number][] = [
    ['Gemini 2.5 Pro', 0],
    ['Opus 4.1', 1],
    ['Claude X', 2],
    ['Grok 4', 3],
    ['Modèle façade', 1],
    ['模型-测试', 2],
  ];
  for (const [name, index] of expected) {
    it(`paints ${JSON.stringify(name)} in palette colour ${index}`, async () => {
      const render = await mountFooter({ provider: 'test', id: longId(String(index)), name });

      const out = render();

      assert.ok(out.includes(`<${palette[index]}>model-${index}-`), JSON.stringify(out));
    });
  }
});

describe('footer run model colour', () => {
  // `printf %s aaaaaaaaaaaaaaaaaaaaaaaaa | cksum` is palette colour 0; the 23-cell prefix alone and `…` hash to others.
  it('paints every fragment of a model id cut to 24 cells in the colour of the whole id', async () => {
    const render = await mountFooter({ provider: 'test', id: 'main', name: 'Main' }, ['a'.repeat(25)]);
    const out = render();
    assert.ok(out.includes(`<${palette[0]}>${'a'.repeat(23)}</><${palette[0]}>…</>`), JSON.stringify(out));
  });
});
