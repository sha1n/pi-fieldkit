import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

// The renderer's pi-tui import records image dimension lookups and its lib/terminal.ts import records sanitizer
// calls; both are otherwise the real modules.
const IMAGE_SPY = new URL('./fixtures/collapse-pi-tui-image-spy.ts', import.meta.url).href;
const TERMINAL_SPY = new URL('./fixtures/terminal-spy.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/extensions/collapse-tool-output/render.ts')) {
      if (specifier === '@earendil-works/pi-tui') return { url: IMAGE_SPY, shortCircuit: true };
      if (specifier.endsWith('/lib/terminal.ts')) return { url: TERMINAL_SPY, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const render = await import('../extensions/collapse-tool-output/render.ts');
const { imageDimensionLookups } = await import('./fixtures/collapse-pi-tui-image-spy.ts');
const { terminalCalls } = await import('./fixtures/terminal-spy.ts');
type CollapseStyle = import('../extensions/collapse-tool-output/settings.ts').CollapseStyle;

/** Characters of output text the collapsed generic preview shows at most, counted before styling and wrapping. */
const MAX_COLLAPSED_PREVIEW_CHARS = 1024;
/** Lines the collapsed generic preview shows at most, as pi shows them. */
const FALLBACK_PREVIEW_LINES = 10;
const WIDTH = 80;
/** Cells the preview text wraps at: the row width less the frame's horizontal padding of one cell on each side. */
const TEXT_WIDTH = WIDTH - 2;
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/**
 * One generic tool row as pi's ToolExecutionComponent drives it: the row state persists across renders, and every
 * render passes a fresh `{ content, details }` wrapper around the result's content array.
 */
function row(style: CollapseStyle) {
  const { resolve } = render.createCollapseResolver({ style: () => style, active: () => true });
  const renderers = resolve('generic', () => ({}))!;
  const state = {};
  return (content: Block[], { expanded = false, durationMs = 1000 } = {}): string[] => {
    const ctx = {
      state,
      invalidate() {},
      expanded,
      isPartial: false,
      isError: false,
      durationMs,
      keyHint: (_key: string, description: string) => description,
      outputPad: 1,
      showImages: false,
      lastComponent: undefined,
    };
    const component = renderers.renderResult!(
      { content, details: undefined } as never,
      { expanded, isPartial: false },
      theme as never,
      ctx as never,
    );
    return component
      .render(WIDTH)
      .map((line) => line.trim())
      .filter((line) => line !== '');
  };
}

const text = (body: string): Block[] => [{ type: 'text', text: body }];
const image: Block = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
const cleanupsOf = (body: string) => terminalCalls.filter((call) => call.text === body).length;

describe('collapsed generic preview budget', () => {
  it(`exports MAX_COLLAPSED_PREVIEW_CHARS as ${MAX_COLLAPSED_PREVIEW_CHARS}`, () => {
    assert.equal((render as Record<string, unknown>).MAX_COLLAPSED_PREVIEW_CHARS, MAX_COLLAPSED_PREVIEW_CHARS);
  });

  it('cuts one long line to the budget and marks the cut', () => {
    const lines = row('off')(text('w'.repeat(100_000)));
    const marker = lines.at(-1);
    assert.equal(marker, '... (preview truncated, to expand)');
    assert.ok(lines.length <= Math.ceil(MAX_COLLAPSED_PREVIEW_CHARS / TEXT_WIDTH) + 1, `${lines.length} rows`);
    assert.equal(lines.slice(0, -1).join(''), 'w'.repeat(MAX_COLLAPSED_PREVIEW_CHARS));
  });

  it('cuts long lines within the line preview and counts the lines it hides', () => {
    const body = Array.from({ length: FALLBACK_PREVIEW_LINES }, (_, i) => String(i).repeat(500)).join('\n');
    const lines = row('off')(text(body));
    assert.ok(lines.length <= Math.ceil(MAX_COLLAPSED_PREVIEW_CHARS / TEXT_WIDTH) + 2, `${lines.length} rows`);
    // 1024 characters cover line 0 (500), its line break, line 1 (500), its line break and 22 characters of line 2.
    assert.equal(lines.at(-1), `... (${FALLBACK_PREVIEW_LINES - 3} more lines, to expand)`);
  });

  it('keeps a preview within the budget as pi shows it', () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    const lines = row('off')(text(body));
    assert.deepEqual(lines, [...Array.from({ length: FALLBACK_PREVIEW_LINES }, (_, i) => `line ${i}`), '... (20 more lines, to expand)']);
  });

  it('shows an expanded result in full', () => {
    const lines = row('off')(text('w'.repeat(5000)), { expanded: true });
    assert.equal(lines.join(''), 'w'.repeat(5000));
  });
});

describe('collapsed result memo', () => {
  for (const style of ['minimal', 'off'] as const) {
    it(`${style}: re-renders of the same content array do not clean its text again`, () => {
      const body = `memo ${style}\n${'m'.repeat(5000)}`;
      const content = text(body);
      const draw = row(style);
      terminalCalls.length = 0;
      const first = draw(content);
      const cleanups = cleanupsOf(body);
      assert.ok(cleanups > 0, 'the first render cleans the text');
      const second = draw(content);
      draw(content);
      assert.equal(cleanupsOf(body), cleanups);
      assert.deepEqual(second, first);
    });

    it(`${style}: new content is cleaned and shown`, () => {
      const draw = row(style);
      draw(text('old one'));
      terminalCalls.length = 0;
      const next = `new\n${'n'.repeat(100)}\nlast`;
      const lines = draw(text(next));
      assert.ok(cleanupsOf(next) > 0);
      assert.match(lines.join('\n'), style === 'minimal' ? /^✓ 3 lines ·/ : /^new\n/);
    });
  }

  it('minimal: a re-render shows the current duration', () => {
    const content = text('one');
    const draw = row('minimal');
    assert.match(draw(content, { durationMs: 1000 })[0]!, /· 1\.0s ·/);
    assert.match(draw(content, { durationMs: 2000 })[0]!, /· 2\.0s ·/);
  });

  it('off: expanding the same content shows all of it', () => {
    const content = text(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'));
    const draw = row('off');
    assert.equal(draw(content).length, FALLBACK_PREVIEW_LINES + 1);
    assert.equal(draw(content, { expanded: true }).length, 20);
  });
});

describe('collapsed preview hidden images', () => {
  it('counts images below the preview without looking up their dimensions', () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    imageDimensionLookups.length = 0;
    const lines = row('off')([...text(body), image, image, image]);
    assert.deepEqual(imageDimensionLookups, []);
    assert.equal(lines.at(-1), '... (13 more lines, to expand)');
  });

  it('looks up the dimensions of an image within the preview', () => {
    imageDimensionLookups.length = 0;
    const lines = row('off')([...text('one\ntwo'), image]);
    assert.equal(imageDimensionLookups.length, 1);
    assert.match(lines.at(-1)!, /1x1/);
  });
});
