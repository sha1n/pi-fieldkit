import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_EVENT_DEPTH,
  MAX_LIVE_MESSAGES,
  MAX_LIVE_TRANSCRIPT_BYTES,
  createTranscript,
  messageFingerprint,
  type Transcript,
  type TranscriptMessage,
} from '../../extensions/subagents/transcript.ts';

/** The fixed text an extension error that is not a string is recorded as. */
const MALFORMED_EXTENSION_ERROR = '[non-string error]';
/** Bytes of extension error text a record keeps (`EXTENSION_ERROR_BYTES`). */
const EXTENSION_ERROR_BYTES = 1024;
/** Far beyond the nesting at which V8's `JSON.stringify` overflows its stack. */
const OVERFLOW_DEPTH = 100_000;

// Deep values are built as JSON text and parsed: V8 parses nesting iteratively, so building them cannot overflow.
/** Nested arrays of depth `depth` around a number; only arrays and objects count as a level. */
const nestedArrays = (depth: number): unknown => JSON.parse(`${'['.repeat(depth)}0${']'.repeat(depth)}`);
/** Nested objects of depth `depth` around a number. */
const nestedObjects = (depth: number): unknown => JSON.parse(`${'{"a":'.repeat(depth)}0${'}'.repeat(depth)}`);

/** JSON bytes, or Infinity for a value JSON cannot measure, so retaining one fails the budget assertion. */
function safeSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function retainedBytes(t: Transcript): number {
  let bytes = t.messages.reduce((sum, message) => sum + safeSize(message), 0) + safeSize(t.streaming);
  for (const tool of t.tools.values()) bytes += safeSize(tool.args) + safeSize(tool.partialResult) + safeSize(tool.result);
  return bytes;
}

/** Whether `value` holds a bigint anywhere; walks iteratively and visits each object once. */
function holdsBigInt(value: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'bigint') return true;
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    stack.push(...Object.values(current));
  }
  return false;
}

/** Everything the transcript retains of a child's events. */
const retained = (t: Transcript) => [t.messages, t.streaming, [...t.tools.values()], t.extensionErrors];

/** Whether `target` is reachable from `root`; walks iteratively and visits each object once. */
function reaches(root: unknown, target: object): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === target) return true;
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    stack.push(...Object.values(current));
  }
  return false;
}

/** Asserts that none of `values` is retained, while the event that carried them may still have taken effect. */
function assertWithheld(t: Transcript, values: readonly object[], what: string): void {
  for (const value of values) assert.equal(reaches(retained(t), value), false, `${what}: an over-deep payload is retained`);
}

const toolStart = (id: string, args: unknown) => ({ type: 'tool_execution_start', toolCallId: id, toolName: 'custom', args });
const assistantEnd = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra },
});

describe('transcript event depth bound', () => {
  it('states a depth far below the JSON stringify overflow and above real pi events', () => {
    assert.ok(Number.isInteger(MAX_EVENT_DEPTH), 'MAX_EVENT_DEPTH is an integer');
    assert.ok(MAX_EVENT_DEPTH >= 32, `MAX_EVENT_DEPTH ${MAX_EVENT_DEPTH} admits real pi events`);
    assert.ok(MAX_EVENT_DEPTH <= 1000, `MAX_EVENT_DEPTH ${MAX_EVENT_DEPTH} stays far below the stringify overflow`);
  });

  it('keeps a record exactly at the depth bound and withholds the payload one level deeper as ignored', () => {
    for (const nest of [nestedArrays, nestedObjects]) {
      const t = createTranscript();
      // The record is one level; its arguments supply the rest.
      const atBound = nest(MAX_EVENT_DEPTH - 1);
      t.apply(toolStart('at', atBound));
      assert.equal(t.tools.get('at')?.args, atBound, 'a record at the bound keeps its arguments');
      assert.equal(t.ignoredRecords, 0);

      const overBound = nest(MAX_EVENT_DEPTH) as object;
      t.apply(toolStart('over', overBound));
      assertWithheld(t, [overBound], 'arguments one level over the bound');
      // The payload is withheld; the tool start itself still takes effect.
      assert.equal(t.tools.get('over')?.status, 'running', 'the over-deep tool start still records a running tool');
      assert.equal(t.toolCallCount, 2);
      assert.equal(t.ignoredRecords, 1, 'the withheld payload is counted');
    }
  });

  it('measures depth across messages, content blocks and nested values', () => {
    const t = createTranscript();
    // record > message > content > block > extra
    const message = (extra: unknown) => ({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'deep', extra }], stopReason: 'stop' },
    });
    t.apply(message(nestedArrays(MAX_EVENT_DEPTH - 4)));
    assert.equal(t.messages.length, 1, 'a message at the bound is kept');
    const overBound = nestedArrays(MAX_EVENT_DEPTH - 3) as object;
    t.apply(message(overBound));
    assertWithheld(t, [overBound], 'a message one level over the bound');
    assert.equal(t.ignoredRecords, 1);
  });

  it('never throws on, retains or charges zero for records nested beyond the stringify overflow', () => {
    const t = createTranscript();
    const deepValues: object[] = [];
    const deep = () => {
      const value = nestedArrays(OVERFLOW_DEPTH) as object;
      deepValues.push(value);
      return value;
    };
    const records = [
      toolStart('args', deep()),
      { type: 'message_start', message: { role: 'assistant', content: [], usage: deep() } },
      { type: 'message_update', usage: deep(), assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
      {
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          contentIndex: 0,
          toolCall: { type: 'toolCall', id: 'c', name: 'x', arguments: deep() },
        },
      },
      { type: 'message_end', message: { role: 'assistant', content: deep(), stopReason: 'stop' } },
      { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'u', extra: deep() }] } },
      { type: 'extension_error', extensionPath: '/ext.ts', event: 'tool_call', error: deep() },
      { type: 'compaction_end', result: deep(), aborted: false },
    ];
    t.apply(toolStart('live', { command: 'ok' }));
    const before = t.ignoredRecords;
    for (const record of records) assert.doesNotThrow(() => t.apply(record));
    t.apply({ type: 'tool_execution_update', toolCallId: 'live', partialResult: deep() });
    t.apply({ type: 'tool_execution_end', toolCallId: 'live', result: deep(), isError: false });
    assert.equal(t.ignoredRecords, before + records.length + 2, 'every record over the bound is counted');
    assertWithheld(t, deepValues, 'records beyond the stringify overflow');
    for (const record of t.extensionErrors) assert.ok(Buffer.byteLength(record.error) <= EXTENSION_ERROR_BYTES);
    assert.ok(Number.isFinite(retainedBytes(t)), 'nothing unmeasurable is retained');
  });

  it('withholds a cyclic payload without hanging', () => {
    const t = createTranscript();
    const args: Record<string, unknown> = { command: 'loop' };
    args.self = args;
    assert.doesNotThrow(() => t.apply(toolStart('cyclic', args)));
    assertWithheld(t, [args], 'cyclic arguments');
    assert.equal(t.ignoredRecords, 1);
  });
});

describe('transcript measurement fails closed', () => {
  it('does not retain tool arguments, partial or final results JSON cannot measure', () => {
    const t = createTranscript();
    t.apply(toolStart('a', { n: 1n }));
    assert.equal(holdsBigInt(retained(t)), false, 'arguments');
    t.apply(toolStart('b', { command: 'ok' }));
    t.apply({
      type: 'tool_execution_update',
      toolCallId: 'b',
      partialResult: { content: [{ type: 'text', text: 'p' }], details: { n: 1n } },
    });
    assert.equal(holdsBigInt(retained(t)), false, 'partial result');
    t.apply({ type: 'tool_execution_update', toolCallId: 'b', partialResult: { n: 1n } });
    assert.equal(holdsBigInt(retained(t)), false, 'partial result without content');
    t.apply({ type: 'tool_execution_end', toolCallId: 'b', result: { n: 1n }, isError: false });
    assert.equal(holdsBigInt(retained(t)), false, 'final result');
  });

  it('does not retain a message or streaming metadata JSON cannot measure', () => {
    const t = createTranscript();
    t.apply(assistantEnd('bad', { usage: { input: 1, extra: 1n } }));
    assert.equal(holdsBigInt(retained(t)), false, 'completed message');
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [], usage: { n: 1n } } });
    assert.equal(holdsBigInt(retained(t)), false, 'streaming usage at start');
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [], extra: { n: 1n } } });
    assert.equal(holdsBigInt(retained(t)), false, 'streaming message at start');
    t.apply({ type: 'message_update', usage: { n: 1n }, assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
    assert.equal(holdsBigInt(retained(t)), false, 'streaming usage update');
    t.apply({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'toolcall_end',
        contentIndex: 1,
        toolCall: { type: 'toolCall', id: 'c', name: 'x', arguments: { n: 1n } },
      },
    });
    assert.equal(holdsBigInt(retained(t)), false, 'streaming tool call');
  });

  it('keeps accounting finite after an unmeasurable value so later records are kept and bounded', () => {
    const t = createTranscript();
    t.apply(assistantEnd('bad', { extra: 1n }));
    t.apply(toolStart('bad', { n: 1n }));
    for (let i = 0; i < 3; i++) t.apply(assistantEnd(`good ${i}`));
    const texts = t.messages.map((m) => (m.content as { text: string }[])[0].text);
    assert.deepEqual(texts.slice(-3), ['good 0', 'good 1', 'good 2']);
    const chunk = 'x'.repeat(MAX_LIVE_TRANSCRIPT_BYTES / 8);
    for (let i = 0; i < 20; i++) t.apply(assistantEnd(`${i} ${chunk}`));
    assert.ok(retainedBytes(t) <= MAX_LIVE_TRANSCRIPT_BYTES, `holds ${retainedBytes(t)} bytes`);
    assert.ok(t.messages.length > 0, 'the budget still admits messages');
  });
});

describe('transcript fingerprints and extension errors never throw', () => {
  it('fingerprints nested or unmeasurable messages to bounded text', () => {
    const deep = nestedObjects(OVERFLOW_DEPTH);
    const messages: TranscriptMessage[] = [
      { role: 'assistant', content: deep },
      { role: 'assistant', content: [{ type: 'text', text: deep }] },
      { role: 'assistant', content: [{ type: 'toolCall', id: deep, name: 'x' }] },
      { role: 'user', content: 'hi', timestamp: deep },
      { role: 'user', content: 'hi', timestamp: 1n },
      { role: 'toolResult', content: [], toolCallId: { n: 1n } },
    ];
    for (const message of messages) {
      let id = '';
      assert.doesNotThrow(() => {
        id = messageFingerprint(message);
      });
      assert.equal(typeof id, 'string');
      assert.ok(id.length > 0 && id.length <= 64, `fingerprint of ${id.length} characters`);
    }
  });

  it('records a malformed extension error as fixed bounded text', () => {
    const errors: unknown[] = [
      { toString: 1, valueOf: 1 },
      [{ toString: 1, valueOf: 1 }],
      [],
      [1, 2],
      null,
      { message: 'leaked detail' },
      nestedArrays(Math.min(50, MAX_EVENT_DEPTH - 1)),
    ];
    const t = createTranscript();
    for (const [i, error] of errors.entries()) {
      assert.doesNotThrow(() => t.apply({ type: 'extension_error', extensionPath: `/ext${i}.ts`, event: 'tool_call', error }));
      const record = t.extensionErrors.at(-1);
      assert.equal(record?.extensionPath, `/ext${i}.ts`, `error ${i} is recorded`);
      assert.equal(record?.error, MALFORMED_EXTENSION_ERROR, `error ${i} is fixed text`);
    }
    assert.ok(Buffer.byteLength(MALFORMED_EXTENSION_ERROR) <= EXTENSION_ERROR_BYTES);
    t.apply({ type: 'extension_error', extensionPath: '/ok.ts', event: 'tool_call', error: 'boom' });
    assert.equal(t.extensionErrors.at(-1)?.error, 'boom', 'a string error is kept as sent');
  });
});

describe('transcript byte budget against deeply nested events', () => {
  it('stays within the budget across many tool ids, messages and results with deep payloads', () => {
    const t = createTranscript();
    const pad = 'p'.repeat(256 * 1024);
    // Each payload is a large measurable string beside a value nested past the stringify overflow.
    const deep = nestedArrays(OVERFLOW_DEPTH);
    const payload = () => ({ pad, deep });
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) {
      t.apply(toolStart(`tool-${i}`, payload()));
      t.apply(assistantEnd(`m${i}`, { extra: payload() }));
    }
    for (let i = 0; i < MAX_LIVE_MESSAGES; i++) {
      t.apply(toolStart(`run-${i}`, { command: `c${i}` }));
      t.apply({ type: 'tool_execution_update', toolCallId: `run-${i}`, partialResult: payload() });
    }
    const bytes = retainedBytes(t);
    assert.ok(bytes <= MAX_LIVE_TRANSCRIPT_BYTES, `retains ${bytes} bytes against a budget of ${MAX_LIVE_TRANSCRIPT_BYTES}`);
  });
});
