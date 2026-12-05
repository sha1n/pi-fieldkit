import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_LIVE_MESSAGES,
  MAX_LIVE_TRANSCRIPT_BYTES,
  MAX_PAYLOAD_BYTES,
  createTranscript,
  type Transcript,
} from '../../extensions/subagents/transcript.ts';
import { current } from '../helpers/current.ts';

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');

/** The JSON of everything the transcript retains per message, tool and stream. */
function retainedBytes(t: Transcript): number {
  let bytes = t.messages.reduce((sum, message) => sum + size(message), 0) + size(t.streaming);
  for (const tool of t.tools.values()) bytes += size(tool);
  return bytes;
}

const assistantEnd = (text: string) => ({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
});
const update = (event: Record<string, unknown>) => ({ type: 'message_update', assistantMessageEvent: event });

function fillHistory(t: Transcript): void {
  const chunk = 'h'.repeat(MAX_LIVE_TRANSCRIPT_BYTES / 16);
  for (let i = 0; i < 40; i++) t.apply(assistantEnd(`${i} ${chunk}`));
}

describe('live transcript accounting', () => {
  it('charges streaming deltas against the budget of a near-full history', () => {
    const t = createTranscript();
    fillHistory(t);
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    t.apply(update({ type: 'text_start', contentIndex: 0 }));
    for (let i = 0; i < 64; i++) t.apply(update({ type: 'text_delta', contentIndex: 0, delta: 's'.repeat(8 * 1024) }));
    assert.ok(retainedBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES, `holds ${retainedBytes(t)} bytes`);
    assert.ok(t.omittedMessages > 0);
  });

  it('charges JSON escapes of streamed text', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    t.apply(update({ type: 'text_start', contentIndex: 0 }));
    for (let i = 0; i < 200; i++) t.apply(update({ type: 'text_delta', contentIndex: 0, delta: '"\n'.repeat(2048) }));
    assert.ok(size(t.streaming) <= MAX_PAYLOAD_BYTES, `streams ${size(t.streaming)} bytes`);
  });

  it('does not retain start metadata beyond the payload budget', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [], blob: 'm'.repeat(MAX_PAYLOAD_BYTES) } });
    assert.ok(size(t.streaming) <= MAX_PAYLOAD_BYTES);
    t.apply({
      type: 'message_update',
      usage: { blob: 'u'.repeat(64 * 1024) },
      assistantMessageEvent: { type: 'text_start', contentIndex: 0 },
    });
    assert.ok(size(t.streaming) <= MAX_PAYLOAD_BYTES);
  });

  it('ignores block indices that would make the content sparse', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [] } });
    t.apply(update({ type: 'text_start', contentIndex: 1e7 }));
    assert.equal(t.streaming?.content.length, 0);
  });

  it('keeps running tools within the budget and the count bound', () => {
    const t = createTranscript();
    fillHistory(t);
    const args = { command: 'a'.repeat(MAX_PAYLOAD_BYTES - 64) };
    for (let i = 0; i < 2 * MAX_LIVE_MESSAGES; i++) {
      t.apply({ type: 'tool_execution_start', toolCallId: `t${i}`, toolName: 'bash', args });
      assert.ok(retainedBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES, `holds ${retainedBytes(t)} bytes after ${i}`);
    }
    assert.ok(t.tools.size <= MAX_LIVE_MESSAGES);
    assert.equal(t.toolCallCount, 2 * MAX_LIVE_MESSAGES);
  });

  it('charges tool metadata', () => {
    const t = createTranscript();
    for (let i = 0; i < 20; i++) {
      t.apply({ type: 'tool_execution_start', toolCallId: `t${i}`, toolName: 'n'.repeat(MAX_PAYLOAD_BYTES), args: {} });
    }
    assert.ok(retainedBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES, `holds ${retainedBytes(t)} bytes`);
  });

  it('caps transient status fields and clears status on release', () => {
    const t = createTranscript();
    t.apply({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: 'e'.repeat(1e6) });
    assert.ok(t.status?.kind === 'retrying' && Buffer.byteLength(t.status.errorMessage ?? '') <= 1024);
    t.apply({ type: 'compaction_start', reason: 'r'.repeat(1e6) });
    const compacting = current(() => t.status);
    assert.ok(compacting?.kind === 'compacting' && Buffer.byteLength(compacting.reason) <= 1024);
    t.release();
    assert.equal(t.status, undefined);
  });
});
