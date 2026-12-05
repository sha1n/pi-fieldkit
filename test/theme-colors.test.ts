import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { singleLine } from '../lib/terminal.ts';
import { registerPiStubs } from './subagents/fixtures/pi-stubs.ts';
import { runView } from './subagents/fixtures/run-views.ts';
import { fakeEvents, fakePi } from './helpers/fake-pi.ts';
import { MAX_SOURCE_BYTES, scanFiles } from './helpers/scan.ts';

// Like the shared pi-tui stub, but the stub theme's markers take no cells, so a painted line keeps its right edge.
const PI_TUI = `data:text/javascript,${encodeURIComponent(`
const MARK = /^(?:\\x1b\\[[0-9;]*m|\\u27e6[^\\u27e7]*\\u27e7)/;
const WIDE = /[\\u1100-\\u115f\\u2e80-\\ua4cf\\uac00-\\ud7a3\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uff60\\uffe0-\\uffe6]/u;
const ZERO_WIDTH = /[\\p{Mn}\\p{Me}\\u200b-\\u200f\\u2060\\ufeff]/u;
const cells = (char) => ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
export const visibleWidth = (text) => {
  let width = 0;
  for (const char of text.replace(/\\x1b\\[[0-9;]*m|\\u27e6[^\\u27e7]*\\u27e7/g, '')) width += cells(char);
  return width;
};
export const truncateToWidth = (text, width) => {
  let out = '', used = 0, i = 0;
  while (i < text.length) {
    const mark = text.slice(i).match(MARK);
    if (mark) { out += mark[0]; i += mark[0].length; continue; }
    const char = String.fromCodePoint(text.codePointAt(i));
    if (used + cells(char) > width) break;
    out += char; used += cells(char); i += char.length;
  }
  return out;
};
`)}`;

registerPiStubs();
registerHooks({
  resolve(specifier, context, next) {
    return specifier === '@earendil-works/pi-tui' ? { url: PI_TUI, shortCircuit: true } : next(specifier, context);
  },
});
const { default: footer } = await import('../extensions/footer/index.ts');
const { runRow } = await import('../extensions/subagents/ui/rows.ts');

const ROOT = fileURLToPath(new URL('..', import.meta.url));

type Rgb = { kind: 'rgb'; r: number; g: number; b: number };

/**
 * A stub of pi's theme whose colours are markers: `⟦<tag>:<token>⟧text⟦/⟧` for a theme token, and
 * `⟦<tag>:rgb(r,g,b)⟧text⟦/⟧` for a concrete colour passed to `style`. `colors` holds distinct concrete
 * colours per `tag`, so output derived from them differs between two stub themes.
 */
function markerTheme(tag: string, base: number) {
  const describe = (color: unknown) =>
    typeof color === 'string'
      ? color
      : color && typeof color === 'object' && 'r' in color
        ? `rgb(${(color as Rgb).r},${(color as Rgb).g},${(color as Rgb).b})`
        : `color:${JSON.stringify(color)}`;
  const mark = (color: unknown, text: string) => `\u27e6${tag}:${describe(color)}\u27e7${text}\u27e6/\u27e7`;
  let next = 0;
  const assigned = new Map<string, Rgb>();
  const colors = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== 'string') return undefined;
        if (!assigned.has(key)) {
          next++;
          assigned.set(key, { kind: 'rgb', r: base, g: next % 256, b: (base + next) % 256 });
        }
        return assigned.get(key);
      },
    },
  );
  return {
    appearance: 'dark' as const,
    colors,
    fg: (color: string, text: string) => mark(color, text),
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    style: (text: string, options: { fg?: unknown; bg?: unknown; bold?: boolean } = {}) =>
      options.fg === undefined ? text : mark(options.fg, text),
  };
}

type FooterComponent = { render(width: number): string[]; invalidate(): void; dispose?(): void };
type FooterFactory = (tui: unknown, theme: unknown, data: unknown) => FooterComponent;
type FooterModel = { provider: string; id: string; name: string };

/** The footer's lines for a session whose context is `percent` full, painted with `theme`. */
async function footerLines(
  theme: unknown,
  percent: number,
  model: FooterModel = { provider: 'stub', id: 'stub-model', name: 'stub-model' },
) {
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
  return factory({ requestRender() {} }, theme, data).render(200);
}

/** An extended-colour SGR (256-colour or 24-bit), with `;` or `:` parameter separators, raw or as source text. */
const RAW_SGR = /\[(?:38|48)[;:][25][;:]/;

/**
 * Every line in a `.ts` file below `root`/`dirs` that emits an extended-colour SGR, and every `.ts` entry that
 * is not a regular file or exceeds `maxBytes`. Links are reported, never followed.
 */
async function rawSgrOffenders(root: string, dirs: string[], maxBytes = MAX_SOURCE_BYTES): Promise<string[]> {
  const offenders: string[] = [];
  for await (const item of scanFiles(root, dirs, (name) => name.endsWith('.ts'), maxBytes)) {
    if (item.kind === 'problem') offenders.push(item.problem);
    if (item.kind !== 'file') continue;
    item.text.split('\n').forEach((line, index) => {
      if (RAW_SGR.test(line)) offenders.push(`${item.path}:${index + 1}: ${line.trim()}`);
    });
  }
  return offenders;
}

/** The colours of the used count and of the `/<window>` in a context cell such as `142k/1.0M`. */
function contextColours(text: string, tag: string) {
  const open = `\u27e6${tag}:([^\u27e7]+)\u27e7`;
  const close = '\u27e6/\u27e7';
  const cell = new RegExp(`${open}([0-9.]+[kM]?)${close}${open}(/[0-9.]+[kM]?)${close}`);
  const match = text.match(cell);
  assert.ok(match, `no themed context cell in ${JSON.stringify(text)}`);
  const [, usedColour, used, windowColour, window] = match;
  return { usedColour, used, windowColour, window };
}

/** The colours a context cell `percent` full may take; a 30 to 49 band may be derived from the theme's colours. */
function expectedColours(percent: number): (colour: string) => boolean {
  if (percent >= 50) return (colour) => colour === 'error';
  if (percent >= 30) return (colour) => colour === 'warning' || colour.startsWith('rgb(');
  if (percent >= 20) return (colour) => colour === 'warning';
  return (colour) => colour === 'success';
}

const BANDS = [100, 50, 49, 30, 29, 20, 19, 6];

describe('theme colours: sources', () => {
  it('no module in extensions/ or lib/ emits a raw 24-bit or 256-colour SGR', async () => {
    assert.deepEqual(await rawSgrOffenders(ROOT, ['extensions', 'lib']), []);
  });

  const extended = [
    '\x1b[38;5;196m',
    '\x1b[48;5;196m',
    '\x1b[38;2;255;0;0m',
    '\x1b[48;2;255;0;0m',
    '\x1b[38:5:196m',
    '\x1b[48:5:196m',
    '\x1b[38:2::255:0:0m',
    '\x1b[48:2::255:0:0m',
    '\x1b[38:2:255:0:0m',
  ];
  for (const sgr of extended) {
    const source = JSON.stringify(sgr).slice(1, -1);
    it(`rejects the extended-colour SGR ${source}, raw and as source text`, () => {
      assert.match(sgr, RAW_SGR);
      assert.match(`const c = '${source}';`, RAW_SGR);
      assert.match(`const c = '${source.replace('\\u001b', '\\x1b')}';`, RAW_SGR);
    });
  }

  for (const sgr of ['\x1b[0m', '\x1b[1m', '\x1b[31m', '\x1b[1;31m', '\x1b[39m', '\x1b[2;3m']) {
    const source = JSON.stringify(sgr).slice(1, -1);
    it(`accepts the non-extended SGR ${source}`, () => {
      assert.doesNotMatch(sgr, RAW_SGR);
      assert.doesNotMatch(`const c = '${source}';`, RAW_SGR);
    });
  }

  it('reports a linked scan root and a linked or oversized .ts entry instead of reading them, and finds a colon-form SGR', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'theme-scan-')));
    try {
      mkdirSync(join(root, 'src', 'nested'), { recursive: true });
      writeFileSync(join(root, 'src', 'clean.ts'), "export const reset = '\\x1b[0m';\n");
      writeFileSync(join(root, 'src', 'nested', 'colon.ts'), "export const red = '\\x1b[38:5:196m';\n");
      writeFileSync(join(root, 'target.txt'), "export const red = '\\x1b[38;5;196m';\n");
      symlinkSync(join(root, 'target.txt'), join(root, 'src', 'link.ts'));
      symlinkSync(join(root, 'src', 'nested'), join(root, 'src', 'dir-link.ts'));
      writeFileSync(join(root, 'src', 'big.ts'), 'x'.repeat(65));

      symlinkSync(join(root, 'src', 'nested'), join(root, 'linked-root'));

      const offenders = await rawSgrOffenders(root, ['src', 'linked-root'], 64);
      assert.deepEqual(offenders.sort(), [
        'linked-root: not a real directory',
        'src/big.ts: larger than 64 bytes',
        'src/dir-link.ts: not a regular file',
        'src/link.ts: not a regular file',
        "src/nested/colon.ts:1: export const red = '\\x1b[38:5:196m';",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('theme colours: footer context count', () => {
  for (const percent of [...BANDS, 0]) {
    it(`paints ${percent}% through the theme`, async () => {
      const line = (await footerLines(markerTheme('T', 10), percent)).find((text) => text.includes('/200k'));
      assert.ok(line, 'the footer has a context cell');
      assert.doesNotMatch(line, RAW_SGR);
      const { usedColour, windowColour, window } = contextColours(line, 'T');
      assert.ok(expectedColours(percent)(usedColour), `used colour ${usedColour} for ${percent}%: ${JSON.stringify(line)}`);
      assert.equal(window, '/200k');
      assert.equal(windowColour, 'dim', JSON.stringify(line));
    });
  }
});

describe('theme colours: footer model name', () => {
  it('paints the model name through the theme, so two themes paint it differently', async () => {
    const model = { provider: 'stub', id: 'theme-model', name: 'Theme Model' };
    const segment = async (tag: string, base: number) => {
      const lines = await footerLines(markerTheme(tag, base), 6, model);
      const line = lines.find((text) => text.includes('theme-model'));
      assert.ok(line, `no model segment in ${JSON.stringify(lines)}`);
      assert.doesNotMatch(line, RAW_SGR);
      const match = line.match(new RegExp(`\u27e6${tag}:([^\u27e7]+)\u27e7theme-model\u27e6/\u27e7`));
      assert.ok(match, `model name not painted by theme ${tag}: ${JSON.stringify(line)}`);
      return match[0];
    };

    const first = await segment('A', 10);
    const second = await segment('B', 200);
    assert.notEqual(first, second);
  });

  it('draws a model id with a line break on one line, the break replaced as singleLine does', async () => {
    const id = 'foo\nbar';
    const lines = await footerLines(markerTheme('T', 10), 6, { provider: 'stub', id, name: 'Multi Line' });
    const expected = singleLine(id);
    assert.ok(
      lines.every((line) => !/[\r\n]/.test(line)),
      JSON.stringify(lines),
    );
    const line = lines.find((text) => text.includes('foo'));
    assert.ok(line, `no model segment in ${JSON.stringify(lines)}`);
    const match = line.match(/\u27e6T:[^\u27e7]+\u27e7(foo[^\u27e6]*)\u27e6\/\u27e7/);
    assert.ok(match, `model id not painted: ${JSON.stringify(line)}`);
    assert.equal(match[1], expected);
  });
});

describe('theme colours: subagent row context cell', () => {
  const row = (percent: number) => {
    const run = runView({ contextTokens: percent * 2_000, contextWindow: 200_000 });
    return runRow(run, { columns: { type: 8, model: 8, description: 8, status: 8 }, now: Date.now(), theme: markerTheme('T', 10) }).text;
  };

  for (const percent of [...BANDS, 0]) {
    it(`paints ${percent}% through the theme`, () => {
      const text = row(percent);
      assert.doesNotMatch(text, RAW_SGR);
      const { usedColour, windowColour, window } = contextColours(text, 'T');
      assert.ok(expectedColours(percent)(usedColour), `used colour ${usedColour} for ${percent}%: ${JSON.stringify(text)}`);
      assert.equal(window, '/200k');
      assert.equal(windowColour, 'dim', JSON.stringify(text));
    });
  }
});
