import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';

// The renderer's pi-tui import is replaced by one that records image dimension lookups; everything else is pi-tui's.
const SPY_URL = new URL('./fixtures/collapse-pi-tui-image-spy.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-tui' && context.parentURL?.endsWith('/extensions/collapse-tool-output/render.ts')) {
      return { url: SPY_URL, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { createCollapseResolver } = await import('../extensions/collapse-tool-output/render.ts');
const { imageDimensionLookups } = await import('./fixtures/collapse-pi-tui-image-spy.ts');
type CollapseStyle = import('../extensions/collapse-tool-output/settings.ts').CollapseStyle;

const MiB = 1024 * 1024;
/** Time the whole worker may take to render every crafted result in every view. */
const DEADLINE_MS = 20_000;
/** Time one view of one 1 MiB result may take: a linear cleanup takes a few milliseconds. */
const VIEW_BOUND_MS = 2_000;
/** The most base64 characters of one image the renderer hands to pi-tui's dimension lookup, which decodes all it gets. */
const IMAGE_DIMENSION_BASE64_CHARS = 64 * 1024;
/** Strings longer than this are never split into lines to draw a collapsed row. */
const SPLIT_LIMIT = 64 * 1024;
const WIDTH = 80;
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/** The lines of a generic tool's result row, without the frame's blank padding lines, trimmed. */
function renderResult(content: Block[], style: CollapseStyle, expanded = false): string[] {
  const { resolve } = createCollapseResolver({ style: () => style, active: () => true });
  const ctx = {
    state: {},
    invalidate() {},
    expanded,
    isPartial: false,
    isError: false,
    durationMs: 1000,
    keyHint: (_key: string, description: string) => description,
    outputPad: 1,
    showImages: false,
    lastComponent: undefined,
  };
  const component = resolve('generic', () => ({}))?.renderResult?.(
    { content, isError: false } as never,
    { expanded, isPartial: false },
    theme as never,
    ctx as never,
  );
  return (component?.render(WIDTH) ?? []).map((line) => line.trim()).filter((line) => line !== '');
}

const text = (body: string): Block[] => [{ type: 'text', text: body }];

describe('collapse renderer cleanup cost', () => {
  it('renders 1 MiB results full of unterminated escape sequence starts in linear time', async () => {
    const worker = new Worker(new URL('./fixtures/collapse-render-cost-worker.ts', import.meta.url), { workerData: { size: MiB } });
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        new Promise<{ name: string; ms: number }[]>((resolvePromise, reject) => {
          worker.once('message', resolvePromise);
          worker.once('error', reject);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`rendering did not finish within ${DEADLINE_MS} ms`)), DEADLINE_MS);
        }),
      ]);
      assert.ok(results.length > 0);
      for (const result of results) assert.ok(result.ms < VIEW_BOUND_MS, `${result.name}: rendered in ${Math.round(result.ms)} ms`);
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });

  it('removes complete 8-bit OSC strings with their payload, as lib/terminal stripAnsi does', () => {
    assert.deepEqual(renderResult(text('a\x9d0;title\x9cb'), 'off', true), ['ab']);
    // The payload's line break goes with the sequence, so the summary counts one line.
    assert.match(renderResult(text('a\x9d0;x\ny\x9cb'), 'minimal')[0]!, /^✓ 1 line ·/);
  });

  it('leaves an unterminated OSC string to control-character removal, as lib/terminal stripAnsi does', () => {
    assert.deepEqual(renderResult(text('x\x1b]0;unterminated'), 'off', true), ['x]0;unterminated']);
  });

  it('counts the lines of a large result without splitting it', () => {
    const count = 200_000;
    const body = Array.from({ length: count }, () => 'line').join('\n');
    assert.ok(body.length > SPLIT_LIMIT);
    const split = String.prototype.split;
    const splitLengths: number[] = [];
    String.prototype.split = function (this: string, ...args: unknown[]) {
      if (this.length > SPLIT_LIMIT) splitLengths.push(this.length);
      return (split as (...a: unknown[]) => string[]).apply(this, args);
    } as typeof split;
    let minimal: string[];
    let collapsed: string[];
    try {
      minimal = renderResult(text(body), 'minimal');
      collapsed = renderResult(text(body), 'off');
    } finally {
      String.prototype.split = split;
    }
    assert.deepEqual(splitLengths, []);
    assert.match(minimal[0]!, new RegExp(`^✓ ${count} lines ·`));
    assert.deepEqual(
      collapsed.slice(0, 10),
      Array.from({ length: 10 }, () => 'line'),
    );
    assert.equal(collapsed[10], `... (${count - 10} more lines, to expand)`);
  });

  it(`hands at most ${IMAGE_DIMENSION_BASE64_CHARS} base64 characters of a hidden image to the dimension lookup`, () => {
    const large = Buffer.concat([Buffer.from(PNG_1X1, 'base64'), Buffer.alloc(3 * MiB)]).toString('base64');
    const small = renderResult([{ type: 'image', data: PNG_1X1, mimeType: 'image/png' }], 'off');
    imageDimensionLookups.length = 0;
    const lines = renderResult([{ type: 'image', data: large, mimeType: 'image/png' }], 'off');
    assert.ok(imageDimensionLookups.length > 0);
    for (const length of imageDimensionLookups) assert.ok(length <= IMAGE_DIMENSION_BASE64_CHARS, `lookup received ${length} characters`);
    // The PNG header is within the cap, so the indicator still shows the image's size.
    assert.deepEqual(lines, small);
    assert.match(lines.join('\n'), /1x1/);
  });

  it('looks up no image dimensions for the minimal summary', () => {
    imageDimensionLookups.length = 0;
    const lines = renderResult([{ type: 'image', data: PNG_1X1, mimeType: 'image/png' }], 'minimal');
    assert.match(lines[0]!, /1 image/);
    assert.deepEqual(imageDimensionLookups, []);
  });
});
