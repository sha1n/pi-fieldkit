import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_EVENT_DEPTH, createTranscript, type Transcript } from '../../extensions/subagents/transcript.ts';

// Event shapes follow pi 1.8.0: `turn_end` carries the assistant message and its tool results
// (pi-agent-core dist/types.d.ts:468-472, emitted at dist/agent-loop.js:156 and :185), `message_end`
// the message (types.d.ts:479-481), `tool_execution_end` the result (types.d.ts:493-500, agent-loop.js:646-655),
// and `compaction_end` a `CompactionResult` whose `details` are extension data (pi-coding-agent
// dist/core/agent-session.js:2744, dist/core/compaction/compaction.d.ts:18-27).

/** Nested arrays one level deeper than any record may be, built as JSON text and parsed so building cannot overflow. */
const overDeep = (): object => JSON.parse(`${'['.repeat(MAX_EVENT_DEPTH + 1)}0${']'.repeat(MAX_EVENT_DEPTH + 1)}`);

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

const retained = (t: Transcript) => [t.messages, t.streaming, [...t.tools.values()], t.extensionErrors, t.status];

function assertWithheld(t: Transcript, payload: object, ignoredBefore: number): void {
  assert.equal(reaches(retained(t), payload), false, 'the over-deep payload is retained');
  assert.equal(t.ignoredRecords, ignoredBefore + 1, 'the withheld payload is counted');
}

const assistant = (extra: Record<string, unknown> = {}) => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'done' }],
  api: 'test',
  provider: 'test',
  model: 'test',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  stopReason: 'stop',
  timestamp: 1,
  ...extra,
});

const deepToolCall = (deep: object) => ({ type: 'toolCall', id: 'call-1', name: 'custom', arguments: { value: deep } });
const toolResult = (details: unknown) => ({
  role: 'toolResult',
  toolCallId: 'call-1',
  toolName: 'custom',
  content: [{ type: 'text', text: 'ok' }],
  details,
  isError: false,
  timestamp: 2,
});

describe('an over-deep event keeps its lifecycle effect while its payload is withheld', () => {
  it('counts a turn whose assistant message is over-deep', () => {
    const t = createTranscript();
    const deep = overDeep();
    t.apply({ type: 'turn_end', message: assistant({ content: [deepToolCall(deep)], stopReason: 'toolUse' }), toolResults: [] });
    assert.equal(t.turns, 1, 'the turn is counted');
    assertWithheld(t, deep, 0);
  });

  it('counts a turn whose tool results are over-deep', () => {
    const t = createTranscript();
    t.apply({ type: 'turn_end', message: assistant(), toolResults: [] });
    const deep = overDeep();
    t.apply({ type: 'turn_end', message: assistant({ stopReason: 'toolUse' }), toolResults: [toolResult({ value: deep })] });
    assert.equal(t.turns, 2, 'the turn is counted');
    assertWithheld(t, deep, 0);
  });

  it('keeps the stop reason and error text of an over-deep last assistant message', () => {
    const t = createTranscript();
    const deep = overDeep();
    const errorMessage = `provider failed ${'e'.repeat(200 * 1024)}`;
    t.apply({ type: 'message_start', message: assistant({ content: [] }) });
    t.apply({
      type: 'message_end',
      message: assistant({ content: [deepToolCall(deep)], stopReason: 'error', errorMessage }),
    });
    assert.equal(t.lastStopReason, 'error');
    const kept = t.lastErrorMessage ?? '';
    assert.ok(kept.startsWith('provider failed '), `the error text is kept: ${kept.slice(0, 40)}`);
    assert.ok(Buffer.byteLength(kept) < Buffer.byteLength(errorMessage), 'the error text is bounded');
    assert.equal(t.streaming, undefined, 'the streaming message is cleared');
    assertWithheld(t, deep, 0);
  });

  it('ends a running tool whose final result is over-deep', () => {
    const t = createTranscript();
    t.apply({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'custom', args: { value: 1 } });
    const deep = overDeep();
    t.apply({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'custom',
      result: { content: [{ type: 'text', text: 'ok' }], details: { value: deep } },
      isError: true,
      durationMs: 5,
    });
    const tool = t.tools.get('call-1');
    assert.notEqual(tool?.status, 'running', 'the tool is no longer running');
    if (tool) {
      assert.equal(tool.status, 'done');
      assert.equal(tool.isError, true);
    }
    assertWithheld(t, deep, 0);
  });

  it('ends compaction when its result is over-deep', () => {
    const t = createTranscript();
    t.apply({ type: 'message_end', message: assistant() });
    assert.equal(t.contextTokens, 2);
    t.apply({ type: 'compaction_start', reason: 'threshold' });
    assert.equal(t.status?.kind, 'compacting');
    const deep = overDeep();
    t.apply({
      type: 'compaction_end',
      reason: 'threshold',
      result: { summary: 's', firstKeptEntryId: 'e1', tokensBefore: 10, details: { value: deep } },
      aborted: false,
      willRetry: false,
    });
    assert.equal(t.status, undefined, 'the compacting state is cleared');
    assert.equal(t.contextTokens, undefined, 'the completed compaction resets the context estimate');
    assertWithheld(t, deep, 0);
  });
});
