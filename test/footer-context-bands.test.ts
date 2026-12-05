import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainTheme, registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { fakeEvents, fakePi } from './helpers/fake-pi.ts';

registerPiStubs();
const { default: footer } = await import('../extensions/footer/index.ts');

type FooterComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, data: unknown) => FooterComponent;

const paint = (token: string, text: string) => `<${token}>${text}</>`;
const tokenTheme = { ...plainTheme, fg: paint };

/** The footer's context line for a session whose context is `percent` full. */
async function contextLine(percent: number): Promise<string> {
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
    model: { provider: 'stub', id: 'stub-model', name: 'stub-model', contextWindow: 200_000, reasoning: false },
    getContextUsage: () => ({ tokens: percent * 2_000, contextWindow: 200_000, percent }),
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
  const line = factory({ requestRender() {} }, tokenTheme, data)
    .render(400)
    .find((text) => text.includes('/200k'));
  assert.ok(line, 'the footer has a context line');
  return line;
}

// The subagents list paints its context column from the same band table.
describe('footer context count colours', () => {
  for (const [percent, band, used] of [
    [100, 'error', '200k'],
    [50, 'error', '100k'],
    [49, 'warning', '98k'],
    [30, 'warning', '60k'],
    [29, 'warning', '58k'],
    [20, 'warning', '40k'],
    [19, 'success', '38k'],
    [6, 'success', '12k'],
    [0, 'success', '0'],
  ] as const) {
    it(`draws ${percent}% as a ${band} chip, inverse video inside the ${band} colour, at the right edge`, async () => {
      const line = await contextLine(percent);
      assert.ok(line.endsWith(paint(band, `\x1b[7m ${used}/200k \x1b[27m`)), JSON.stringify(line));
      assert.doesNotMatch(line, /CTX|█|░/);
    });
  }
});
