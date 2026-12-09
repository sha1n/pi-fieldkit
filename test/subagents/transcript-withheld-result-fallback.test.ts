import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_EVENT_DEPTH, MAX_PAYLOAD_BYTES, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';

/** Nested arrays one level deeper than any record may be, built as JSON text and parsed so building cannot overflow. */
const overDeep = (): object => JSON.parse(`${'['.repeat(MAX_EVENT_DEPTH + 1)}0${']'.repeat(MAX_EVENT_DEPTH + 1)}`);

/** Bytes of the retained value as the transcript's own budget measures it: its JSON, structure and escapes included. */
const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');

const emptyBlocks = (count: number) => Array.from({ length: count }, () => ({ type: 'text', text: '' }));
/** Text whose JSON is twice its UTF-8 length: every quote is escaped. */
const quotes = '"'.repeat(MAX_PAYLOAD_BYTES);

/** Results whose fallback, cut by text bytes alone, would serialize past `MAX_PAYLOAD_BYTES`. */
const oversizedFallbacks: [string, () => unknown][] = [
  ['many empty text blocks beside deep details', () => ({ content: emptyBlocks(64 * 1024), details: { value: overDeep() } })],
  [
    'text that doubles when escaped beside deep details',
    () => ({ content: [{ type: 'text', text: quotes }], details: { value: overDeep() } }),
  ],
  [
    'many empty text blocks beside oversized details',
    () => ({ content: emptyBlocks(64 * 1024), details: { pad: 'd'.repeat(MAX_PAYLOAD_BYTES) } }),
  ],
];

/** Text of mixed multi-byte characters, a surrogate pair and characters JSON escapes, well past `MAX_PAYLOAD_BYTES`. */
const mixed = 'é"😀\\\n\u0001日'.repeat(Math.ceil(MAX_PAYLOAD_BYTES / 8));

/** Withheld result texts whose escaped JSON is longer than their UTF-8. */
const escapedTexts: [string, string][] = [
  ['512 KiB of quotation marks', '"'.repeat(512 * 1024)],
  ['multi-byte text mixed with characters JSON escapes', mixed],
];

/** The kept fallback with `text` as its only block, as the budget measures it. */
const fallbackBytes = (text: string) => serializedBytes({ content: [{ type: 'text', text }] });

/**
 * Asserts the fallback keeps one text block holding the longest prefix of `text` whose serialized fallback fits
 * `MAX_PAYLOAD_BYTES`: it fits, the prefix one code point longer does not, and no code point is split.
 */
function assertLongestFittingPrefix(value: unknown, text: string, what: string): void {
  const content = (value as { content?: Array<{ type: string; text: string }> } | undefined)?.content;
  assert.equal(content?.length, 1, `${what}: one text block is kept`);
  const kept = content[0]!.text;
  assert.equal(content[0]!.type, 'text');
  assert.ok(text.startsWith(kept), `${what}: the kept text is a prefix`);
  assert.ok(kept.isWellFormed(), `${what}: no code point is split`);
  assert.ok(kept.length < text.length, `${what}: the text is cut`);
  assertWithinPayload(value, what);
  const nextPoint = String.fromCodePoint(text.codePointAt(kept.length)!);
  const longer = fallbackBytes(kept + nextPoint);
  assert.ok(
    longer > MAX_PAYLOAD_BYTES,
    `${what}: kept ${kept.length} code units (${fallbackBytes(kept)} serialized bytes); one more code point would serialize to ${longer} bytes, within ${MAX_PAYLOAD_BYTES}`,
  );
}

function started(): Transcript {
  const t = createTranscript();
  t.apply({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'custom', args: { value: 1 } });
  return t;
}

function assertWithinPayload(value: unknown, what: string): void {
  const bytes = serializedBytes(value);
  assert.ok(bytes <= MAX_PAYLOAD_BYTES, `${what}: retains ${bytes} serialized bytes against ${MAX_PAYLOAD_BYTES}`);
}

describe('the fallback kept for a withheld tool result is bounded by its serialized size', () => {
  for (const [name, result] of oversizedFallbacks) {
    it(`bounds the final result of ${name}`, () => {
      const t = started();
      t.apply({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'custom', result: result(), isError: false });
      assert.equal(t.tools.get('call-1')?.status, 'done');
      assertWithinPayload(t.tools.get('call-1')?.result, 'final result');
    });

    it(`bounds the partial result of ${name}`, () => {
      const t = started();
      t.apply({ type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'custom', args: {}, partialResult: result() });
      assertWithinPayload(t.tools.get('call-1')?.partialResult, 'partial result');
    });
  }

  for (const [name, text] of escapedTexts) {
    it(`keeps the longest escaped prefix that fits of ${name}`, () => {
      for (const kind of ['final', 'partial'] as const) {
        const t = started();
        const result = { content: [{ type: 'text', text }], details: { value: overDeep() } };
        if (kind === 'final') t.apply({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'custom', result, isError: false });
        else t.apply({ type: 'tool_execution_update', toolCallId: 'call-1', toolName: 'custom', args: {}, partialResult: result });
        const tool = t.tools.get('call-1');
        assertLongestFittingPrefix(kind === 'final' ? tool?.result : tool?.partialResult, text, `${kind} result`);
      }
    });
  }

  it('keeps the text of a result whose details are withheld', () => {
    const t = started();
    t.apply({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'custom',
      result: { content: [{ type: 'text', text: 'ok' }], details: { value: overDeep() } },
      isError: false,
    });
    assert.deepEqual(t.tools.get('call-1')?.result, { content: [{ type: 'text', text: 'ok' }] });
  });
});
