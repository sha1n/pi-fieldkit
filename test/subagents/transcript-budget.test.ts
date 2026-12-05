import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_LIVE_TRANSCRIPT_BYTES, MAX_PAYLOAD_BYTES, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');

function liveBytes(t: Transcript): number {
  let bytes = t.messages.reduce((sum, message) => sum + size(message), 0) + size(t.streaming?.content);
  for (const tool of t.tools.values()) bytes += size(tool.args) + size(tool.partialResult) + size(tool.result);
  return bytes;
}

const assistantEnd = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra },
});

describe('live transcript byte budget', () => {
  it('states a positive budget larger than one payload', () => {
    assert.ok(Number.isInteger(MAX_LIVE_TRANSCRIPT_BYTES) && MAX_LIVE_TRANSCRIPT_BYTES > MAX_PAYLOAD_BYTES);
  });

  it('drops the oldest messages to stay within the budget and counts them as omitted', () => {
    const t = createTranscript();
    const chunk = 'x'.repeat(MAX_LIVE_TRANSCRIPT_BYTES / 8);
    for (let i = 0; i < 20; i++) t.apply(assistantEnd(`${i} ${chunk}`));
    assert.ok(liveBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES, `holds ${liveBytes(t)} bytes`);
    assert.equal(t.omittedMessages + t.messages.length, 20);
    assert.ok(t.omittedMessages > 0);
    assert.ok((t.lastAssistantText ?? '').startsWith('19 '));
  });

  it('omits a single message larger than the budget', () => {
    const t = createTranscript();
    t.apply(assistantEnd('y'.repeat(MAX_LIVE_TRANSCRIPT_BYTES + 1)));
    assert.equal(t.messages.length, 0);
    assert.equal(t.omittedMessages, 1);
    assert.ok(Buffer.byteLength(t.lastAssistantText ?? '') < MAX_PAYLOAD_BYTES);
  });

  it('bounds the streaming message', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    t.apply({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
    for (let i = 0; i < 40; i++) {
      t.apply({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'z'.repeat(64 * 1024) } });
    }
    assert.ok(size(t.streaming?.content) <= MAX_PAYLOAD_BYTES + 64);
    t.apply({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'z'.repeat(4 * MAX_PAYLOAD_BYTES) },
    });
    assert.ok(size(t.streaming?.content) <= MAX_PAYLOAD_BYTES);
  });

  it('bounds the arguments, partial and final results of tools', () => {
    const t = createTranscript();
    const huge = { content: [{ type: 'text', text: 'r'.repeat(4 * MAX_PAYLOAD_BYTES) }], details: { big: 'd'.repeat(MAX_PAYLOAD_BYTES) } };
    t.apply({
      type: 'tool_execution_start',
      toolCallId: 't1',
      toolName: 'write',
      args: { path: 'a', content: 'w'.repeat(2 * MAX_PAYLOAD_BYTES) },
    });
    assert.ok(size(t.tools.get('t1')!.args) <= MAX_PAYLOAD_BYTES);
    assert.deepEqual(t.activity, ['write a']);
    t.apply({ type: 'tool_execution_update', toolCallId: 't1', toolName: 'write', partialResult: huge });
    const partial = t.tools.get('t1')!.partialResult as { content: { text: string }[] };
    assert.ok(size(partial) <= MAX_PAYLOAD_BYTES + 64);
    assert.ok(partial.content[0]!.text.startsWith('rrrr'));
    t.apply({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'write', result: huge, isError: false });
    assert.ok(size(t.tools.get('t1')!.result) <= MAX_PAYLOAD_BYTES + 64);
  });

  it('drops partial results of running tools last, once no history is left', () => {
    const t = createTranscript();
    const partial = { content: [{ type: 'text', text: 'p'.repeat(MAX_PAYLOAD_BYTES - 100) }] };
    const tools = Math.ceil(MAX_LIVE_TRANSCRIPT_BYTES / MAX_PAYLOAD_BYTES) + 2;
    for (let i = 0; i < tools; i++) {
      t.apply({ type: 'tool_execution_start', toolCallId: `t${i}`, toolName: 'bash', args: { command: 'x' } });
      t.apply({ type: 'tool_execution_update', toolCallId: `t${i}`, toolName: 'bash', partialResult: partial });
    }
    assert.ok(liveBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES);
    assert.equal(t.tools.size, tools, 'running tools are kept');
    assert.notEqual(t.tools.get(`t${tools - 1}`)!.partialResult, undefined, 'the newest partial result is kept');
  });

  it('bounds the last error message', () => {
    const t = createTranscript();
    t.apply(assistantEnd('', { stopReason: 'error', errorMessage: 'E'.repeat(4 * MAX_PAYLOAD_BYTES) }));
    assert.ok(Buffer.byteLength(t.lastErrorMessage ?? '') < MAX_PAYLOAD_BYTES);
  });
});
