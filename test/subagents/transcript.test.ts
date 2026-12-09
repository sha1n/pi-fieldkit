import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createTranscript, formatToolActivity, type Transcript } from '../../extensions/subagents/transcript.ts';
import { current } from '../helpers/current.ts';

type Event = Record<string, any>;

function fixture(name: string): Event[] {
  const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Event);
}

function reduce(events: Event[]): Transcript {
  const transcript = createTranscript();
  for (const event of events) transcript.apply(event);
  return transcript;
}

/** Applies events up to and including the first one matching `match`; returns its index. */
function applyThrough(transcript: Transcript, events: Event[], from: number, match: (e: Event) => boolean): number {
  for (let i = from; i < events.length; i++) {
    transcript.apply(events[i]);
    if (match(events[i])) return i;
  }
  throw new Error('no matching event');
}

const isUpdate = (kind: string, contentIndex?: number) => (e: Event) =>
  e.type === 'message_update' &&
  e.assistantMessageEvent.type === kind &&
  (contentIndex === undefined || e.assistantMessageEvent.contentIndex === contentIndex);

const finalAssistants = (events: Event[]) =>
  events.filter((e) => e.type === 'message_end' && e.message.role === 'assistant').map((e) => e.message);

describe('transcript: plain text reply', () => {
  const events = fixture('transcript-text.jsonl');

  it('keeps the completed messages in order', () => {
    const t = reduce(events);
    assert.deepEqual(
      t.messages.map((m: any) => m.role),
      ['user', 'assistant'],
    );
    assert.deepEqual(t.messages[1], finalAssistants(events)[0]);
    assert.equal(t.streaming, undefined);
  });

  it('reports the last assistant text, stop reason, and turn count', () => {
    const t = reduce(events);
    assert.equal(t.lastAssistantText, 'Found it.\nThe auth code is in src/auth.ts.');
    assert.equal(t.lastStopReason, 'stop');
    assert.equal(t.lastErrorMessage, undefined);
    assert.equal(t.turns, 1);
    assert.equal(t.toolCallCount, 0);
  });

  it('uses the first line of assistant text as the activity line', () => {
    assert.deepEqual(reduce(events).activity, ['Found it.']);
  });

  it('starts empty', () => {
    const t = createTranscript();
    assert.deepEqual(t.messages, []);
    assert.equal(t.streaming, undefined);
    assert.equal(t.tools.size, 0);
    assert.deepEqual(t.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
    assert.equal(t.turns, 0);
    assert.equal(t.toolCallCount, 0);
    assert.equal(t.contextTokens, undefined);
    assert.equal(t.lastAssistantText, undefined);
    assert.equal(t.lastStopReason, undefined);
    assert.deepEqual(t.activity, []);
    assert.equal(t.status, undefined);
    assert.deepEqual(t.extensionErrors, []);
    assert.equal(t.ignoredRecords, 0);
    assert.equal(t.released, false);
  });
});

describe('transcript: streaming partial', () => {
  const events = fixture('transcript-text.jsonl');

  it('creates the partial at assistant message_start, not for user messages', () => {
    const t = createTranscript();
    let i = applyThrough(t, events, 0, (e) => e.type === 'message_end' && e.message.role === 'user');
    assert.equal(t.streaming, undefined);
    assert.equal(t.messages.length, 1);
    i = applyThrough(t, events, i + 1, (e) => e.type === 'message_start');
    const streaming = current(() => t.streaming);
    assert.equal(streaming?.role, 'assistant');
    assert.deepEqual(streaming?.content, []);
  });

  it('assembles text deltas by contentIndex and replaces them with the authoritative block at text_end', () => {
    const t = createTranscript();
    let i = applyThrough(t, events, 0, isUpdate('text_delta', 0));
    assert.deepEqual(t.streaming?.content, [{ type: 'text', text: 'Found it.\nThe auth ' }]);
    i = applyThrough(t, events, i + 1, isUpdate('text_delta', 0));
    assert.deepEqual(t.streaming?.content, [{ type: 'text', text: 'Found it.\nThe auth code is in src/auth.ts.' }]);
    assert.deepEqual(t.streaming?.usage, events[i].usage);
  });

  it('prefers text_end content over the accumulated deltas', () => {
    const t = createTranscript();
    const u = events.find(isUpdate('text_delta'))!.usage;
    t.apply(events.find((e) => e.type === 'message_start' && e.message.role === 'assistant'));
    t.apply({ type: 'message_update', usage: u, assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
    t.apply({ type: 'message_update', usage: u, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Helo' } });
    t.apply({ type: 'message_update', usage: u, assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'Hello' } });
    assert.deepEqual(t.streaming?.content, [{ type: 'text', text: 'Hello' }]);
  });

  it('drops a non-string text or thinking from a malformed streamed block when its end carries no content', () => {
    const t = createTranscript();
    const u = events.find(isUpdate('text_delta'))!.usage;
    const update = (event: Event) => t.apply({ type: 'message_update', usage: u, assistantMessageEvent: event });
    t.apply(events.find((e) => e.type === 'message_start' && e.message.role === 'assistant'));
    update({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'text', text: 42 } });
    update({ type: 'toolcall_end', contentIndex: 1, toolCall: { type: 'thinking', thinking: { nested: true } } });
    update({ type: 'text_end', contentIndex: 0 });
    update({ type: 'thinking_end', contentIndex: 1 });
    assert.deepEqual(t.streaming?.content, [
      { type: 'text', text: '' },
      { type: 'thinking', thinking: '' },
    ]);
  });

  it('replaces the partial with the authoritative message at message_end', () => {
    const t = createTranscript();
    const i = applyThrough(t, events, 0, (e) => e.type === 'message_end' && e.message.role === 'assistant');
    assert.equal(t.streaming, undefined);
    assert.deepEqual(t.messages.at(-1), events[i].message);
  });

  it('does not count streaming usage; usage comes from completed assistant messages', () => {
    const t = createTranscript();
    applyThrough(t, events, 0, isUpdate('text_end'));
    assert.deepEqual(t.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });
});

describe('transcript: thinking then text', () => {
  const events = fixture('transcript-thinking.jsonl');

  it('streams thinking and text into separate blocks by contentIndex', () => {
    const t = createTranscript();
    let i = applyThrough(t, events, 0, isUpdate('thinking_delta', 0));
    assert.deepEqual(t.streaming?.content, [{ type: 'thinking', thinking: 'The user wants ' }]);
    i = applyThrough(t, events, i + 1, isUpdate('thinking_end', 0));
    assert.deepEqual(t.streaming?.content, [{ type: 'thinking', thinking: 'The user wants a greeting.' }]);
    applyThrough(t, events, i + 1, isUpdate('text_delta', 1));
    assert.deepEqual(t.streaming?.content, [
      { type: 'thinking', thinking: 'The user wants a greeting.' },
      { type: 'text', text: 'Hello there.' },
    ]);
  });

  it('reports only the text as the last assistant text and activity', () => {
    const t = reduce(events);
    assert.equal(t.lastAssistantText, 'Hello there.');
    assert.deepEqual(t.activity, ['Hello there.']);
    assert.deepEqual(t.messages.at(-1), finalAssistants(events)[0]);
  });
});

describe('transcript: parallel tool calls', () => {
  const events = fixture('transcript-parallel-tools.jsonl');

  it('streams tool-call blocks and replaces them with the complete call at toolcall_end', () => {
    const t = createTranscript();
    let i = applyThrough(t, events, 0, isUpdate('toolcall_start', 1));
    const block = t.streaming?.content[1];
    assert.ok(block?.type === 'toolCall', `block type: ${block?.type}`);
    assert.equal(block.id, 'toolu_read1');
    assert.equal(block.name, 'read');
    i = applyThrough(t, events, i + 1, isUpdate('toolcall_end', 1));
    assert.deepEqual(t.streaming?.content[1], events[i].assistantMessageEvent.toolCall);
    assert.deepEqual(t.streaming?.content[0], { type: 'text', text: 'Let me look at the code.' });
  });

  it('tracks each tool by toolCallId: running state and the latest partial output', () => {
    const t = createTranscript();
    let i = applyThrough(t, events, 0, (e) => e.type === 'tool_execution_start' && e.toolCallId === 'toolu_bash1');
    assert.deepEqual([...t.tools.keys()], ['toolu_read1', 'toolu_bash1']);
    const read = t.tools.get('toolu_read1')!;
    assert.equal(read.toolName, 'read');
    assert.deepEqual(read.args, { path: 'src/auth.ts' });
    assert.equal(read.status, 'running');
    assert.equal(t.toolCallCount, 2);

    i = applyThrough(t, events, i + 1, (e) => e.type === 'tool_execution_update');
    assert.deepEqual(t.tools.get('toolu_bash1')!.partialResult, events[i].partialResult);
    i = applyThrough(t, events, i + 1, (e) => e.type === 'tool_execution_update');
    assert.deepEqual(t.tools.get('toolu_bash1')!.partialResult, events[i].partialResult);
    assert.equal(t.tools.get('toolu_bash1')!.status, 'running');
  });

  it('records the result, error flag, and duration at tool_execution_end', () => {
    const t = reduce(events);
    const read = t.tools.get('toolu_read1')!;
    assert.equal(read.status, 'done');
    assert.equal(read.isError, true);
    assert.deepEqual(read.result, { content: [{ type: 'text', text: 'ENOENT: no such file' }], details: {} });
    assert.equal(read.durationMs, 3);
    const bash = t.tools.get('toolu_bash1')!;
    assert.equal(bash.status, 'done');
    assert.equal(bash.isError, false);
    assert.deepEqual(bash.result, { content: [{ type: 'text', text: 'src/login.ts:3:login()' }], details: {} });
    assert.equal(bash.durationMs, 41);
  });

  it('keeps assistant and tool result messages in order', () => {
    const t = reduce(events);
    assert.deepEqual(
      t.messages.map((m: any) => m.role),
      ['user', 'assistant', 'toolResult', 'toolResult', 'assistant'],
    );
  });

  it('sums usage over assistant messages', () => {
    const t = reduce(events);
    const { cost, ...tokens } = t.usage;
    assert.deepEqual(tokens, { input: 2300, output: 105, cacheRead: 11000, cacheWrite: 250 });
    assert.ok(Math.abs(cost - 0.015) < 1e-9, `cost ${cost}`);
  });

  it('counts turns and tool calls', () => {
    const t = reduce(events);
    assert.equal(t.turns, 2);
    assert.equal(t.toolCallCount, 2);
  });

  it('keeps the last three activity lines, oldest first, with tool calls in pi style', () => {
    const t = createTranscript();
    applyThrough(t, events, 0, (e) => e.type === 'tool_execution_start' && e.toolCallId === 'toolu_bash1');
    assert.deepEqual(t.activity, ['Let me look at the code.', 'read src/auth.ts', '$ grep -rn login src']);
    const full = reduce(events);
    assert.deepEqual(full.activity, ['read src/auth.ts', '$ grep -rn login src', 'Login lives in src/login.ts.']);
    assert.equal(full.lastAssistantText, 'Login lives in src/login.ts.');
    assert.equal(full.lastStopReason, 'stop');
  });
});

describe('transcript: stop reasons', () => {
  it('reports error, its message, and no assistant text after a failed retry', () => {
    const t = reduce(fixture('transcript-retry-error.jsonl'));
    assert.equal(t.lastStopReason, 'error');
    assert.equal(t.lastErrorMessage, '529 overloaded');
    assert.equal(t.lastAssistantText, undefined);
    assert.equal(t.turns, 2);
    assert.deepEqual(t.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
  });

  it('reports aborted, keeping text the aborted reply produced', () => {
    const t = reduce(fixture('transcript-aborted.jsonl'));
    assert.equal(t.lastStopReason, 'aborted');
    assert.equal(t.lastAssistantText, 'Now working on step');
    assert.equal(t.streaming, undefined);
    assert.equal(t.turns, 2);
  });

  it('skips a later tool-only reply when choosing the last assistant text, as pi does', () => {
    const events = fixture('transcript-parallel-tools.jsonl');
    const t = createTranscript();
    applyThrough(t, events, 0, (e) => e.type === 'message_end' && e.message.role === 'assistant');
    assert.equal(t.lastStopReason, 'toolUse');
    assert.equal(t.lastAssistantText, 'Let me look at the code.');

    const aborted = fixture('transcript-aborted.jsonl');
    const u = createTranscript();
    for (const e of aborted) {
      if (e.type === 'message_end' && e.message.stopReason === 'aborted') {
        u.apply({ ...e, message: { ...e.message, content: [] } });
      } else {
        u.apply(e);
      }
    }
    assert.equal(u.lastStopReason, 'aborted');
    assert.equal(u.lastAssistantText, 'Step one done.');
  });
});

describe('transcript: status', () => {
  it('shows a retry while auto_retry is in progress and clears it at auto_retry_end', () => {
    const events = fixture('transcript-retry-error.jsonl');
    const t = createTranscript();
    const i = applyThrough(t, events, 0, (e) => e.type === 'auto_retry_start');
    assert.deepEqual(t.status, {
      kind: 'retrying',
      attempt: 1,
      maxAttempts: 1,
      delayMs: 2000,
      errorMessage: '529 overloaded',
    });
    applyThrough(t, events, i + 1, (e) => e.type === 'auto_retry_end');
    assert.equal(t.status, undefined);
  });

  it('clears the retry status after a successful retry', () => {
    const t = createTranscript();
    t.apply({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded' });
    assert.equal(t.status?.kind, 'retrying');
    t.apply({ type: 'auto_retry_end', success: true, attempt: 2 });
    assert.equal(t.status, undefined);
  });

  it('shows compaction while it runs and clears it at compaction_end', () => {
    const t = createTranscript();
    t.apply({ type: 'compaction_start', reason: 'threshold' });
    assert.deepEqual(t.status, { kind: 'compacting', reason: 'threshold' });
    t.apply({
      type: 'compaction_end',
      reason: 'threshold',
      result: {
        summary: 'Summary',
        firstKeptEntryId: 'abc123',
        tokensBefore: 150000,
        estimatedTokensAfter: 32000,
        usage: {},
        details: {},
      },
      aborted: false,
      willRetry: false,
    });
    assert.equal(t.status, undefined);

    t.apply({ type: 'compaction_start', reason: 'overflow' });
    t.apply({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'failed' });
    assert.equal(t.status, undefined);
  });
});

describe('transcript: context tokens', () => {
  const usage = (fields: Record<string, unknown>) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...fields });
  const assistantEnd = (usageOf: unknown, stopReason = 'stop'): Event => ({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: usageOf, stopReason, timestamp: 1 },
  });
  const COMPACTED: Event = {
    type: 'compaction_end',
    reason: 'threshold',
    result: { summary: 'Summary', firstKeptEntryId: 'abc123', tokensBefore: 150_000, estimatedTokensAfter: 32_000, usage: {}, details: {} },
    aborted: false,
    willRetry: false,
  };

  it('is the total tokens of a completed assistant message', () => {
    assert.equal(reduce(fixture('transcript-text.jsonl')).contextTokens, 7234);
    assert.equal(reduce([assistantEnd(usage({ input: 10, output: 5, totalTokens: 900 }))]).contextTokens, 900);
  });

  for (const [name, totalTokens] of [
    ['missing', undefined],
    ['zero', 0],
    ['negative', -1],
    ['not a number', '900'],
  ] as const) {
    it(`is the sum of input, output, cache read and cache write when the total is ${name}`, () => {
      const fields = { input: 120, output: 14, cacheRead: 7_000, cacheWrite: 100, ...(totalTokens === undefined ? {} : { totalTokens }) };
      assert.equal(reduce([assistantEnd(fields)]).contextTokens, 7_234);
    });
  }

  it('is the value of the last assistant message, not a sum', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 100 })), assistantEnd(usage({ totalTokens: 250 }))]);
    assert.equal(t.contextTokens, 250);
    t.apply(assistantEnd(usage({ totalTokens: 180 })));
    assert.equal(t.contextTokens, 180);
    assert.equal(reduce(fixture('transcript-parallel-tools.jsonl')).contextTokens, 7375);
  });

  for (const stopReason of ['aborted', 'error']) {
    it(`keeps the previous value when the message ends as ${stopReason}`, () => {
      const t = reduce([assistantEnd(usage({ totalTokens: 100 })), assistantEnd(usage({ totalTokens: 999 }), stopReason)]);
      assert.equal(t.contextTokens, 100);
      assert.equal(reduce([assistantEnd(usage({ totalTokens: 999 }), stopReason)]).contextTokens, undefined);
    });
  }

  it('keeps the previous value when a message reports no tokens or no usage', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 100 }))]);
    t.apply(assistantEnd(usage({ totalTokens: 0 })));
    assert.equal(t.contextTokens, 100);
    t.apply(assistantEnd(undefined));
    assert.equal(t.contextTokens, 100);
    t.apply(assistantEnd('garbage'));
    assert.equal(t.contextTokens, 100);
    assert.equal(reduce([assistantEnd(usage({}))]).contextTokens, undefined);
  });

  it('ignores the usage of messages that are not assistant messages', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 100 }))]);
    t.apply({ type: 'message_end', message: { role: 'user', content: 'q', usage: usage({ totalTokens: 999 }) } });
    t.apply({ type: 'message_end', message: { role: 'toolResult', toolCallId: 't1', content: [], usage: usage({ totalTokens: 999 }) } });
    assert.equal(t.contextTokens, 100);
  });

  it('is not set by the usage of a message that is still streaming', () => {
    const t = createTranscript();
    t.apply({ type: 'message_start', message: { role: 'assistant', content: [], usage: usage({ totalTokens: 500 }) } });
    t.apply({
      type: 'message_update',
      usage: usage({ totalTokens: 600 }),
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'working' },
    });
    assert.equal(t.contextTokens, undefined);
  });

  it('is unknown after a completed compaction, until the next assistant message', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 150_000 }))]);
    t.apply({ type: 'compaction_start', reason: 'threshold' });
    assert.equal(t.contextTokens, 150_000);
    t.apply(COMPACTED);
    assert.equal(t.contextTokens, undefined);
    t.apply(assistantEnd(usage({ totalTokens: 999 }), 'aborted'));
    assert.equal(t.contextTokens, undefined);
    t.apply(assistantEnd(usage({ totalTokens: 33_000 })));
    assert.equal(t.contextTokens, 33_000);
  });

  it('is unknown after a completed overflow compaction that pi retries', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 150_000 }))]);
    t.apply({ ...COMPACTED, reason: 'overflow', willRetry: true });
    assert.equal(t.contextTokens, undefined);
  });

  it('keeps its value when a compaction is aborted or fails', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 150_000 }))]);
    t.apply({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
    assert.equal(t.contextTokens, 150_000);
    t.apply({ type: 'compaction_end', reason: 'overflow', aborted: false, willRetry: false, errorMessage: 'failed' });
    assert.equal(t.contextTokens, 150_000);
  });

  it('is kept after release', () => {
    const t = reduce([assistantEnd(usage({ totalTokens: 4_200 }))]);
    t.release();
    assert.equal(t.contextTokens, 4_200);
    t.apply(assistantEnd(usage({ totalTokens: 9_999 })));
    assert.equal(t.contextTokens, 4_200);
  });
});

describe('transcript: diagnostics', () => {
  it('keeps extension_error records', () => {
    const t = createTranscript();
    const record = { type: 'extension_error', extensionPath: '/ext/a.ts', event: 'tool_call', error: 'boom' };
    t.apply(record);
    assert.deepEqual(t.extensionErrors, [{ extensionPath: '/ext/a.ts', event: 'tool_call', error: 'boom' }]);
    assert.equal(t.ignoredRecords, 0);
  });

  it('ignores and counts unknown or malformed records without throwing', () => {
    const t = createTranscript();
    for (const record of [{ type: 'bogus_event' }, {}, null, 'text', 42, { type: 7 }]) t.apply(record);
    assert.equal(t.ignoredRecords, 6);
    assert.deepEqual(t.messages, []);
    assert.equal(t.turns, 0);
  });

  it('does not count known pi events it has no use for', () => {
    const t = createTranscript();
    for (const record of [
      { type: 'agent_start' },
      { type: 'turn_start' },
      { type: 'agent_end', messages: [], willRetry: false },
      { type: 'agent_settled', aborted: false },
      { type: 'queue_update', steering: [], followUp: [] },
    ]) {
      t.apply(record);
    }
    assert.equal(t.ignoredRecords, 0);
  });

  it('tolerates updates for messages and tools it never saw start', () => {
    const t = createTranscript();
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    t.apply({ type: 'message_update', usage, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' } });
    t.apply({ type: 'tool_execution_update', toolCallId: 'nope', toolName: 'bash', args: {}, partialResult: { content: [], details: {} } });
    t.apply({ type: 'tool_execution_end', toolCallId: 'nope', toolName: 'bash', result: { content: [], details: {} }, isError: false });
    assert.equal(t.streaming, undefined);
  });
});

describe('transcript: release (invariant 6)', () => {
  const events = fixture('transcript-parallel-tools.jsonl');

  it('drops the message history and tool states but keeps the summary', () => {
    const t = reduce(events);
    assert.equal(t.lastStopReason, 'stop');
    t.release();
    assert.equal(t.released, true);
    assert.deepEqual(t.messages, []);
    assert.equal(t.streaming, undefined);
    assert.equal(t.tools.size, 0);
    assert.equal(t.turns, 2);
    assert.equal(t.toolCallCount, 2);
    assert.equal(t.usage.input, 2300);
    assert.equal(t.lastAssistantText, 'Login lives in src/login.ts.');
    // The run consumed the stop reason when it ended; release keeps no stop metadata.
    assert.equal(t.lastStopReason, undefined);
  });

  it('drops events applied after release', () => {
    const t = createTranscript();
    applyThrough(t, events, 0, isUpdate('text_delta', 0));
    t.release();
    assert.equal(t.streaming, undefined);
    for (const e of events) t.apply(e);
    t.apply({ type: 'bogus_event' });
    assert.deepEqual(t.messages, []);
    assert.equal(t.streaming, undefined);
    assert.equal(t.tools.size, 0);
    assert.equal(t.turns, 0);
    assert.equal(t.toolCallCount, 0);
    assert.equal(t.ignoredRecords, 0);
    assert.equal(t.lastAssistantText, undefined);
  });

  it('is idempotent', () => {
    const t = reduce(events);
    t.release();
    t.release();
    assert.equal(t.released, true);
  });
});

describe('formatToolActivity', () => {
  it('formats built-in tools like pi', () => {
    assert.equal(formatToolActivity('bash', { command: 'ls -la' }), '$ ls -la');
    assert.equal(formatToolActivity('read', { path: 'src/a.ts' }), 'read src/a.ts');
    assert.equal(formatToolActivity('read', { file_path: 'src/b.ts' }), 'read src/b.ts');
    assert.equal(formatToolActivity('grep', { pattern: 'login', path: 'src' }), 'grep /login/ in src');
    assert.equal(formatToolActivity('grep', { pattern: 'login' }), 'grep /login/ in .');
    assert.equal(formatToolActivity('find', { pattern: '*.ts', path: 'src' }), 'find *.ts in src');
    assert.equal(formatToolActivity('find', { pattern: '*.ts' }), 'find *.ts in .');
    assert.equal(formatToolActivity('ls', { path: 'src' }), 'ls src');
    assert.equal(formatToolActivity('ls', {}), 'ls .');
    assert.equal(formatToolActivity('edit', { path: 'a.ts', edits: [] }), 'edit a.ts');
    assert.equal(formatToolActivity('write', { path: 'a.ts', content: 'x\ny' }), 'write a.ts');
  });

  it('keeps an activity line to one line', () => {
    assert.equal(formatToolActivity('bash', { command: 'cd src\nmake test' }), '$ cd src');
  });

  it('names other tools and tolerates missing arguments', () => {
    const line = formatToolActivity('WebSearch', { query: 'pi rpc\nmode' });
    assert.ok(line.startsWith('WebSearch'), line);
    assert.ok(!line.includes('\n'), line);
    assert.ok(formatToolActivity('bash', undefined).startsWith('$'));
    assert.ok(formatToolActivity('read', null).startsWith('read'));
  });
});
