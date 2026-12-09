import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCollapseResolver } from '../extensions/collapse-tool-output/render.ts';

const WIDTH = 80;
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };

type Block = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

/**
 * One generic tool row in the `off` style, rendered as pi's ToolExecutionComponent does: the row state persists, and
 * every final render passes a fresh `{ content, details }` wrapper around the same content array.
 */
function row() {
  const { resolve } = createCollapseResolver({ style: () => 'off', active: () => true });
  const renderers = resolve('generic', () => ({}))!;
  const state = {};
  return (content: Block[]): string => {
    const ctx = {
      state,
      invalidate() {},
      expanded: false,
      isPartial: false,
      isError: false,
      durationMs: 1000,
      keyHint: (_key: string, description: string) => description,
      outputPad: 1,
      showImages: false,
      lastComponent: undefined,
    };
    const component = renderers.renderResult!(
      { content, details: undefined } as never,
      { expanded: false, isPartial: false },
      theme as never,
      ctx as never,
    );
    return component
      .render(WIDTH)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join('\n');
  };
}

describe('collapsed result memo and image blocks', () => {
  it('shows the MIME type of an image block replaced in the same array with the same data', () => {
    const content: Block[] = [
      { type: 'text', text: 'pic' },
      { type: 'image', data: PNG_1X1, mimeType: 'image/png' },
    ];
    const draw = row();
    const before = draw(content);
    assert.match(before, /image\/png/);
    assert.match(before, /1x1/);
    content[1] = { type: 'image', data: PNG_1X1, mimeType: 'image/jpeg' };
    const after = draw(content);
    assert.match(after, /image\/jpeg/);
    assert.doesNotMatch(after, /image\/png/);
    // The JPEG decoder finds no dimensions in PNG data.
    assert.doesNotMatch(after, /1x1/);
  });

  it('decodes a replaced image block with the decoder for its new MIME type', () => {
    const content: Block[] = [
      { type: 'text', text: 'pic' },
      { type: 'image', data: PNG_1X1, mimeType: 'image/jpeg' },
    ];
    const draw = row();
    assert.doesNotMatch(draw(content), /1x1/);
    content[1] = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
    const after = draw(content);
    assert.match(after, /image\/png/);
    assert.match(after, /1x1/);
  });

  it('shows the MIME type of an image block whose mimeType changed in place', () => {
    const image: Block = { type: 'image', data: PNG_1X1, mimeType: 'image/png' };
    const content: Block[] = [{ type: 'text', text: 'pic' }, image];
    const draw = row();
    assert.match(draw(content), /image\/png/);
    image.mimeType = 'image/jpeg';
    const after = draw(content);
    assert.match(after, /image\/jpeg/);
    assert.doesNotMatch(after, /image\/png|1x1/);
  });
});
