import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';

// The renderer's lib/terminal.ts import records sanitizer calls; it is otherwise the real module.
const TERMINAL_SPY = new URL('./fixtures/terminal-spy.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('/lib/terminal.ts') && context.parentURL?.endsWith('/extensions/collapse-tool-output/render.ts')) {
      return { url: TERMINAL_SPY, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const render = await import('../extensions/collapse-tool-output/render.ts');
const { terminalCalls } = await import('./fixtures/terminal-spy.ts');
type CollapseStyle = import('../extensions/collapse-tool-output/settings.ts').CollapseStyle;

const WIDTH = 80;
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
/** Line breaks a collapsed redraw may still look for: the preview's own lines, not the whole text. */
const PREVIEW_SCAN_BOUND = 20;

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
// The status color is drawn as a tag so that a test can read which one a row uses.
const taggedTheme = { ...theme, bg: (token: string, text: string) => `<${token}>${text}` };

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type Options = { isPartial?: boolean; isError?: boolean; durationMs?: number };

/**
 * One generic tool row as pi's ToolExecutionComponent drives it: the row state persists, and every render passes a
 * fresh `{ content, details }` wrapper around the content array pi received, which pi forwards by reference from
 * partial and final updates alike.
 */
function row(style: CollapseStyle) {
  const { resolve } = render.createCollapseResolver({ style: () => style, active: () => true });
  const renderers = resolve('generic', () => ({}))!;
  const state = {};
  return (content: Block[], { isPartial = false, isError = false, durationMs = 1000 }: Options = {}): string[] => {
    const ctx = {
      state,
      invalidate() {},
      expanded: false,
      isPartial,
      isError,
      durationMs,
      keyHint: (_key: string, description: string) => description,
      outputPad: 1,
      showImages: false,
      lastComponent: undefined,
    };
    const component = renderers.renderResult!(
      { content, details: undefined } as never,
      { expanded: false, isPartial },
      theme as never,
      ctx as never,
    );
    return component
      .render(WIDTH)
      .map((line) => line.trim())
      .filter((line) => line !== '');
  };
}

const cleanupsOf = (text: string) => terminalCalls.filter((call) => call.text === text).length;

/** Runs `draw` and counts the line-break searches (String indexOf/includes for '\n') on `text` it makes. */
function lineScans(text: string, draw: () => void): number {
  const { indexOf, includes, split } = String.prototype;
  let scans = 0;
  String.prototype.indexOf = function (this: string, ...args: [string, number?]) {
    if (this === text && args[0] === '\n') scans++;
    return indexOf.apply(this, args);
  };
  String.prototype.includes = function (this: string, ...args: [string, number?]) {
    if (this === text && args[0] === '\n') scans++;
    return includes.apply(this, args);
  };
  String.prototype.split = function (this: string, ...args: unknown[]) {
    if (this === text) scans += PREVIEW_SCAN_BOUND + 1;
    return (split as (...a: unknown[]) => string[]).apply(this, args);
  } as typeof split;
  try {
    draw();
  } finally {
    Object.assign(String.prototype, { indexOf, includes, split });
  }
  return scans;
}

/** Runs `draw` and counts the Array filter, flatMap, map, reduce and forEach calls on `content` it makes. */
function contentScans(content: Block[], draw: () => void): number {
  const names = ['filter', 'flatMap', 'map', 'reduce', 'forEach'] as const;
  const saved = names.map((name) => Array.prototype[name]);
  let scans = 0;
  names.forEach((name, i) => {
    const original = saved[i] as (...args: unknown[]) => unknown;
    (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
      if (this === content) scans++;
      return original.apply(this, args);
    };
  });
  try {
    draw();
  } finally {
    names.forEach((name, i) => {
      (Array.prototype as unknown as Record<string, unknown>)[name] = saved[i];
    });
  }
  return scans;
}

describe('collapsed result memo invalidation', () => {
  it('off: a final render after a partial one shows the text changed in place in the same array', () => {
    const block: Block = { type: 'text', text: 'partial output' };
    const content = [block];
    const draw = row('off');
    assert.deepEqual(draw(content, { isPartial: true }), ['partial output']);
    block.text = 'final output';
    assert.deepEqual(draw(content), ['final output']);
  });

  for (const style of ['off', 'minimal'] as const) {
    it(`${style}: a final render shows a text block changed in place after an earlier final render`, () => {
      const block: Block = { type: 'text', text: 'one' };
      const content = [block];
      const draw = row(style);
      const first = draw(content);
      block.text = 'one\ntwo\nthree';
      const second = draw(content);
      assert.notDeepEqual(second, first);
      assert.match(second.join('\n'), style === 'off' ? /^one\ntwo\nthree$/ : /^✓ 3 lines ·/);
    });

    it(`${style}: a final render shows a block added to the same array`, () => {
      const content: Block[] = [{ type: 'text', text: 'one' }];
      const draw = row(style);
      draw(content);
      content.push({ type: 'image', data: PNG_1X1, mimeType: 'image/png' });
      assert.match(draw(content).join('\n'), style === 'off' ? /image\/png/ : /1 image/);
    });
  }

  it('off: a final render shows an image block whose data changed in place', () => {
    const image: Block = { type: 'image', data: 'not an image', mimeType: 'image/png' };
    const content: Block[] = [{ type: 'text', text: 'pic' }, image];
    const draw = row('off');
    const before = draw(content);
    image.data = PNG_1X1;
    const after = draw(content);
    assert.notDeepEqual(after, before);
    assert.match(after.join('\n'), /1x1/);
  });

  it('off: partial renders clean the text on every render, unchanged or not', () => {
    const text = `partial ${'p'.repeat(200)}`;
    const content: Block[] = [{ type: 'text', text }];
    const draw = row('off');
    terminalCalls.length = 0;
    draw(content, { isPartial: true });
    const once = cleanupsOf(text);
    assert.ok(once > 0);
    draw(content, { isPartial: true });
    assert.equal(cleanupsOf(text), once * 2);
  });
});

describe('collapsed result memo of summary facts', () => {
  const body = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');

  for (const style of ['minimal', 'off'] as const) {
    it(`${style}: a repeat final render does not recount the lines of unchanged content`, () => {
      const content: Block[] = [{ type: 'text', text: body }];
      const draw = row(style);
      let first: string[] = [];
      assert.ok(
        lineScans(body, () => {
          first = draw(content);
        }) > PREVIEW_SCAN_BOUND,
        'the first render counts the lines',
      );
      let second: string[] = [];
      const scans = lineScans(body, () => {
        second = draw(content);
      });
      assert.ok(scans <= PREVIEW_SCAN_BOUND, `${scans} line-break searches`);
      assert.deepEqual(second, first);
      assert.match(second.join('\n'), style === 'minimal' ? /^✓ 5000 lines ·/ : /\.\.\. \(4990 more lines, to expand\)$/);
    });

    it(`${style}: a repeat final render does not rescan unchanged content for images`, () => {
      const content: Block[] = [
        { type: 'text', text: 'pic' },
        { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
        { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
      ];
      const draw = row(style);
      let first: string[] = [];
      assert.ok(
        contentScans(content, () => {
          first = draw(content);
        }) > 0,
        'the first render scans the content',
      );
      let second: string[] = [];
      assert.equal(
        contentScans(content, () => {
          second = draw(content);
        }),
        0,
      );
      assert.deepEqual(second, first);
      assert.match(second.join('\n'), style === 'minimal' ? /2 images/ : /image\/png/);
    });
  }

  it('minimal: a redraw of unchanged content shows the current status and duration', () => {
    const content: Block[] = [{ type: 'text', text: 'one' }];
    const draw = row('minimal');
    assert.match(draw(content, { durationMs: 1000 })[0]!, /^✓ 1 line · 1\.0s ·/);
    assert.match(draw(content, { durationMs: 2500, isError: true })[0]!, /^✗ 1 line · 2\.5s ·/);
  });

  it('off: a redraw of unchanged content uses the current status color', () => {
    const { resolve } = render.createCollapseResolver({ style: () => 'off', active: () => true });
    const renderers = resolve('generic', () => ({}))!;
    const state = {};
    const content: Block[] = [{ type: 'text', text: 'one' }];
    const draw = (isError: boolean) =>
      renderers.renderResult!(
        { content, details: undefined } as never,
        { expanded: false, isPartial: false },
        taggedTheme as never,
        {
          state,
          invalidate() {},
          expanded: false,
          isPartial: false,
          isError,
          keyHint: (_k: string, d: string) => d,
          outputPad: 1,
          showImages: false,
        } as never,
      )
        .render(WIDTH)
        .join('\n');
    assert.match(draw(false), /<toolSuccessBg>/);
    assert.match(draw(true), /<toolErrorBg>/);
  });
});
