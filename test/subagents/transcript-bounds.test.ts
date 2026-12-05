import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as transcriptModule from '../../extensions/subagents/transcript.ts';
import { createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';

type Event = Record<string, any>;

/** Issue #22 contract: the live message bound, exported so that callers and tests can state it. */
const MAX_LIVE_MESSAGES = (transcriptModule as Record<string, unknown>).MAX_LIVE_MESSAGES as number | undefined;

function liveBound(): number {
  assert.equal(typeof MAX_LIVE_MESSAGES, 'number', 'transcript.ts exports MAX_LIVE_MESSAGES');
  assert.ok(Number.isInteger(MAX_LIVE_MESSAGES) && MAX_LIVE_MESSAGES! > 0, 'MAX_LIVE_MESSAGES is a positive integer');
  return MAX_LIVE_MESSAGES!;
}

/** `omittedMessages` is the issue #22 count of completed messages dropped from the head of `messages`. */
/** The text of a message's first content block; every message these tests build starts with a text block. */
const firstText = (content: unknown) => {
  const block: unknown = Array.isArray(content) ? content[0] : undefined;
  return typeof block === 'object' && block !== null && 'text' in block ? block.text : undefined;
};
const omitted = (t: Transcript) => t.omittedMessages;

const userEnd = (text: string): Event => ({ type: 'message_end', message: { role: 'user', content: text } });
const assistantEnd = (text: string): Event => ({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
});

function toolRound(t: Transcript, i: number): void {
  const id = `tool${i}`;
  t.apply({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: `echo ${i}` } }],
      stopReason: 'toolUse',
    },
  });
  t.apply({ type: 'tool_execution_start', toolCallId: id, toolName: 'bash', args: { command: `echo ${i}` } });
  t.apply({
    type: 'tool_execution_update',
    toolCallId: id,
    toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'partial' }] },
  });
  t.apply({
    type: 'tool_execution_end',
    toolCallId: id,
    toolName: 'bash',
    result: { content: [{ type: 'text', text: `${i}` }] },
    isError: false,
  });
  t.apply({
    type: 'message_end',
    message: { role: 'toolResult', toolCallId: id, toolName: 'bash', content: [{ type: 'text', text: `${i}` }], isError: false },
  });
}

describe('live transcript memory bounds (issue #22)', () => {
  it('drops the partial result of a tool once it completes, keeping the final result', () => {
    const t = createTranscript();
    t.apply({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } });
    t.apply({
      type: 'tool_execution_update',
      toolCallId: 't1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'x'.repeat(100_000) }] },
    });
    assert.ok(t.tools.get('t1')!.partialResult !== undefined, 'a running tool shows its partial result');
    t.apply({
      type: 'tool_execution_end',
      toolCallId: 't1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'done' }] },
      isError: false,
    });
    const tool = t.tools.get('t1')!;
    assert.equal(tool.status, 'done');
    assert.deepEqual(tool.result, { content: [{ type: 'text', text: 'done' }] });
    assert.equal(tool.partialResult, undefined);
  });

  it('caps extension errors on insertion to the newest ten, before any release', () => {
    const t = createTranscript();
    for (let i = 0; i < 100; i++) {
      t.apply({ type: 'extension_error', extensionPath: `/ext${i}.ts`, event: 'tool_call', error: `e${i}` });
    }
    assert.equal(t.released, false);
    assert.equal(t.extensionErrors.length, 10);
    assert.deepEqual(
      t.extensionErrors.map((e) => e.error),
      Array.from({ length: 10 }, (_, i) => `e${90 + i}`),
    );
  });

  it('keeps at most MAX_LIVE_MESSAGES completed messages, the newest, and counts the omitted ones', () => {
    const max = liveBound();
    const t = createTranscript();
    assert.equal(omitted(t), 0);
    const total = max + 7;
    for (let i = 0; i < total; i++) t.apply(i % 2 === 0 ? userEnd(`message ${i}`) : assistantEnd(`message ${i}`));
    assert.equal(t.messages.length, max);
    assert.equal(omitted(t), 7);
    const texts = t.messages.map((m) => (typeof m.content === 'string' ? m.content : firstText(m.content)));
    assert.equal(texts[0], `message ${7}`);
    assert.equal(texts.at(-1), `message ${total - 1}`);
    const lastAssistant = total % 2 === 0 ? total - 1 : total - 2;
    assert.equal(t.lastAssistantText, `message ${lastAssistant}`);
  });

  it('keeps no omitted count while the history fits the bound', () => {
    const max = liveBound();
    const t = createTranscript();
    for (let i = 0; i < Math.min(3, max); i++) t.apply(userEnd(`m${i}`));
    assert.equal(omitted(t), 0);
  });

  it('bounds completed tool states with the history, keeps running tools, and keeps the total tool count', () => {
    const max = liveBound();
    const t = createTranscript();
    const rounds = 3 * max;
    for (let i = 0; i < rounds; i++) toolRound(t, i);
    t.apply({ type: 'tool_execution_start', toolCallId: 'running', toolName: 'bash', args: { command: 'sleep 1' } });
    assert.ok(t.tools.size <= max + 1, `tools holds ${t.tools.size} states, bound ${max + 1}`);
    assert.equal(t.tools.get('running')?.status, 'running');
    assert.equal(t.tools.get(`tool${rounds - 1}`)?.status, 'done', 'the newest completed tool is kept');
    assert.equal(t.tools.has('tool0'), false, 'the oldest completed tool is dropped');
    assert.equal(t.toolCallCount, rounds + 1);
    assert.ok(t.messages.length <= max);
  });
});
