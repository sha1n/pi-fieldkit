import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainTheme, registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { fakeEvents, fakePi } from './helpers/fake-pi.ts';

registerPiStubs();
const { default: footer } = await import('../extensions/footer/index.ts');

type FooterComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, data: unknown) => FooterComponent;

const usage = (input: number, output: number, total: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

async function mountFooter() {
  const { pi, handler } = fakePi({
    events: fakeEvents(),
    exec: () => Promise.resolve({ code: 1, stdout: '', stderr: '', killed: false, truncated: false }),
    getThinkingLevel: () => 'off',
  });
  footer(pi);

  const auth = { oauth: false };
  const model = { provider: 'anthropic', id: 'claude-x', name: 'Claude X', contextWindow: 200_000, reasoning: false };
  const entries = [{ type: 'message', id: 'a1', message: { role: 'assistant', usage: usage(1000, 500, 0.0125) } }];
  let factory: FooterFactory | undefined;
  const ctx = {
    hasUI: true,
    mode: 'tui',
    model,
    getContextUsage: () => ({ tokens: 1500, contextWindow: 200_000, percent: 0.75 }),
    modelRegistry: { isUsingOAuth: () => auth.oauth },
    sessionManager: {
      getCwd: () => '/tmp/project',
      getLeafId: () => 'a1',
      getEntryCount: () => entries.length,
      getEntries: () => entries,
      getBranch: () => entries,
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
  const component = factory({ requestRender() {} }, plainTheme, data);
  const render = () => component.render(400).join('\n');
  return { auth, render };
}

describe('footer in RPC mode', () => {
  it('does no footer work on session_start', async () => {
    const execs: string[][] = [];
    const { pi, handler } = fakePi({
      events: fakeEvents(),
      exec: (_cmd: string, args: string[]) => {
        execs.push(args);
        return Promise.resolve({ code: 1, stdout: '', stderr: '', killed: false, truncated: false });
      },
      getThinkingLevel: () => 'off',
    });
    footer(pi);

    let setFooterCalls = 0;
    const ctx = {
      hasUI: true,
      mode: 'rpc',
      model: undefined,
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
        setFooter() {
          setFooterCalls++;
        },
      },
    };
    await handler('session_start')!({ type: 'session_start' }, ctx);

    assert.equal(setFooterCalls, 0, 'setFooter was called in RPC mode');
    assert.deepEqual(execs, [], 'git was spawned in RPC mode');
  });
});

describe('footer cost label', () => {
  it('shows (sub) after the user logs in with OAuth and nothing else changes', async () => {
    const { auth, render } = await mountFooter();
    assert.match(render(), /\$0\.013/);

    auth.oauth = true;

    const after = render();
    assert.match(after, /\(sub\)/);
    assert.doesNotMatch(after, /\$0\.013/);
  });

  it('shows the dollar cost after the user logs out of OAuth and nothing else changes', async () => {
    const { auth, render } = await mountFooter();
    auth.oauth = true;
    assert.match(render(), /\(sub\)/);

    auth.oauth = false;

    const after = render();
    assert.match(after, /\$0\.013/);
    assert.doesNotMatch(after, /\(sub\)/);
  });
});
