import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentToolDetails } from '../../extensions/subagents/tools.ts';
import { plainPiTheme, plainTheme, registerPiStubs } from './fixtures/pi-stubs.ts';
import { stub } from '../helpers/stub.ts';

registerPiStubs();
const { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, formatNotification, formatRunResult, truncateOutput } = await import(
  '../../extensions/subagents/output.ts'
);
const { createTranscript, formatToolActivity, headBytes } = await import('../../extensions/subagents/transcript.ts');
const { renderAgentResultText, renderNotificationMessage } = await import('../../extensions/subagents/ui/render.ts');
const { selectLabels } = await import('../../extensions/subagents/ui/format.ts');

/** Work done by whole-string operations while `fn` ran, summed over every call. */
interface Work {
  /** UTF-8 bytes produced by Buffer and TextEncoder encodes and measures. */
  encodedBytes: number;
  /** Code units read by replace, split, indexOf, search, trims, and produced by Array#join. */
  scanned: number;
  /** Calls of String#codePointAt: one per code point measured. */
  codePoints: number;
}

type Fn = (...args: any[]) => any;

function observe(fn: () => void): Work {
  const work: Work = { encodedBytes: 0, scanned: 0, codePoints: 0 };
  const restore: Array<() => void> = [];
  const patch = <T extends object>(target: T, key: keyof T, wrap: (original: Fn) => Fn) => {
    const original = target[key] as Fn;
    target[key] = wrap(original) as T[keyof T];
    restore.push(() => (target[key] = original as T[keyof T]));
  };
  patch(
    Buffer,
    'from',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const result = original.apply(this, args);
        if (typeof args[0] === 'string') work.encodedBytes += result.length;
        return result;
      },
  );
  patch(
    Buffer,
    'byteLength',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const result = original.apply(this, args);
        if (typeof args[0] === 'string') work.encodedBytes += result;
        return result;
      },
  );
  patch(
    TextEncoder.prototype,
    'encodeInto',
    (original) =>
      function (this: TextEncoder, ...args: unknown[]) {
        const result = original.apply(this, args);
        work.encodedBytes += result.written;
        return result;
      },
  );
  const scanAll = (original: Fn) =>
    function (this: string, ...args: unknown[]) {
      work.scanned += this.length;
      return original.apply(this, args);
    };
  for (const key of ['replace', 'split', 'trim', 'trimStart', 'trimEnd'] as const) patch(String.prototype, key, scanAll);
  patch(
    String.prototype,
    'indexOf',
    (original) =>
      function (this: string, ...args: unknown[]) {
        const from = Math.max(0, Number(args[1] ?? 0) || 0);
        const result = original.apply(this, args);
        work.scanned += result === -1 ? Math.max(0, this.length - from) : result - from + 1;
        return result;
      },
  );
  const exec = RegExp.prototype.exec;
  patch(
    RegExp.prototype,
    'test',
    () =>
      function (this: RegExp, input: string) {
        const start = this.sticky || this.global ? this.lastIndex : 0;
        const match = exec.call(this, input);
        work.scanned += match ? match.index + match[0].length - start + 1 : input.length - start;
        return match !== null;
      },
  );
  patch(
    String.prototype,
    'search',
    (original) =>
      function (this: string, ...args: unknown[]) {
        const result = original.apply(this, args);
        work.scanned += result === -1 ? this.length : result + 1;
        return result;
      },
  );
  patch(
    String.prototype,
    'codePointAt',
    (original) =>
      function (this: string, ...args: unknown[]) {
        work.codePoints++;
        return original.apply(this, args);
      },
  );
  patch(
    Array.prototype,
    'join',
    (original) =>
      function (this: unknown[], ...args: unknown[]) {
        const result = original.apply(this, args);
        work.scanned += result.length;
        return result;
      },
  );
  try {
    fn();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  return work;
}

const HUGE = 4 * 1024 * 1024;
const ACTIVITY_LINE_BYTES = 1024;
const LAST_TEXT_BYTES = 2 * MAX_OUTPUT_BYTES;

/** Reference: the previous implementation, on well-formed text: encode it all, cut at a code point boundary. */
function referenceHead(text: string, maxBytes: number): string {
  const wellFormed = text.toWellFormed();
  const buf = Buffer.from(wellFormed, 'utf8');
  if (buf.length <= maxBytes) return wellFormed;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

describe('headBytes', () => {
  it('encodes no more bytes than it keeps', () => {
    for (const unit of ['x', 'é', '中', '😀']) {
      const text = unit.repeat(HUGE / unit.length);
      let head = '';
      const work = observe(() => (head = headBytes(text, 1024)));
      assert.equal(head, referenceHead(unit.repeat(1024), 1024), unit);
      assert.ok(work.encodedBytes <= 1024, `${unit}: encoded ${work.encodedBytes} bytes`);
    }
  });

  it('keeps whole code points at the cut and returns well-formed text', () => {
    const samples = ['é', '中', '😀', 'a😀', 'ab😀c', '\ud83d', 'a\ud83db', '\ude00x'];
    for (const unit of samples) {
      const text = unit.repeat(400);
      for (const max of [0, 1, 2, 3, 4, 5, 7, 100, 1023, 4096]) {
        const head = headBytes(text, max);
        assert.equal(head, referenceHead(text, max), `${JSON.stringify(unit)} at ${max}`);
        assert.ok(head.isWellFormed());
      }
    }
  });

  it('keeps a genuine U+FFFD that ends the kept text', () => {
    const text = `${'a'.repeat(1021)}\uFFFDbcd`;
    assert.equal(headBytes(text, 1024), `${'a'.repeat(1021)}\uFFFD`);
  });

  it('returns a text that fits unchanged', () => {
    const text = '😀é中'.repeat(10);
    assert.equal(headBytes(text, 1024), text);
    assert.equal(headBytes('', 0), '');
  });
});

describe('output truncation', () => {
  it('measures a long result once and no further than it keeps', () => {
    const text = 'x'.repeat(HUGE);
    let truncated = false;
    const work = observe(() => (truncated = truncateOutput(text, '/s/a.jsonl').truncated));
    assert.equal(truncated, true);
    assert.ok(work.encodedBytes <= MAX_OUTPUT_BYTES + 1024, `encoded ${work.encodedBytes} bytes`);
    assert.ok(work.scanned <= MAX_OUTPUT_BYTES + 1024, `scanned ${work.scanned} code units`);
    assert.ok(work.codePoints <= MAX_OUTPUT_BYTES + 1024, `measured ${work.codePoints} code points`);
  });

  it('escapes a background completion once, within its budget', () => {
    const summary = {
      agentId: 'aaaaaa',
      type: 'explore',
      description: 'd',
      status: 'completed' as const,
      turns: 1,
      tokens: 1,
      cost: 0,
      finalText: 'a<&>'.repeat(HUGE / 4),
      sessionFile: '/s/a.jsonl',
    };
    let content = '';
    const work = observe(() => (content = formatNotification(summary)));
    assert.ok(Buffer.byteLength(content) <= MAX_OUTPUT_BYTES);
    assert.match(content, /<result>(a&lt;&amp;&gt;)+/);
    // The kept result is joined into <result> and then into the message.
    const bound = 3 * MAX_OUTPUT_BYTES + 4096;
    assert.ok(work.scanned <= bound, `scanned ${work.scanned} code units`);
    assert.ok(work.encodedBytes <= bound, `encoded ${work.encodedBytes} bytes`);
    assert.ok(work.codePoints <= MAX_OUTPUT_BYTES / 10, `measured ${work.codePoints} code points`);
  });

  it('measures a long truncation marker once, and no further than the budget', () => {
    const sessionFile = `/${'p'.repeat(HUGE)}`;
    const fits = observe(() => assert.equal(truncateOutput('ok', sessionFile).text, 'ok'));
    assert.ok(fits.codePoints <= MAX_OUTPUT_BYTES + 1024, `measured ${fits.codePoints} code points`);
    let text = '';
    const cut = observe(() => (text = truncateOutput('x'.repeat(2 * MAX_OUTPUT_BYTES), sessionFile).text));
    assert.ok(text.startsWith('\n\n[Output truncated'));
    assert.equal(Buffer.byteLength(text), MAX_OUTPUT_BYTES);
    assert.ok(cut.codePoints <= 2 * MAX_OUTPUT_BYTES + 1024, `measured ${cut.codePoints} code points`);
  });

  const failed = (reason: string, stderrTail: string) => ({
    agentId: 'aaaaaa',
    type: 'explore',
    description: 'd',
    status: 'failed' as const,
    reason,
    stderrTail,
    turns: 1,
    tokens: 1,
    cost: 0,
    finalText: 'f',
    sessionFile: '/s/a.jsonl',
  });

  it('measures a long failure reason and stderr tail no further than the diagnostics keep', () => {
    const summary = failed('r<'.repeat(HUGE / 2), 's&'.repeat(HUGE / 2));
    for (const format of [() => formatNotification(summary), () => formatRunResult(summary).text]) {
      const work = observe(format);
      assert.ok(work.codePoints <= 4 * MAX_OUTPUT_BYTES, `measured ${work.codePoints} code points`);
      assert.ok(work.encodedBytes <= 4 * MAX_OUTPUT_BYTES, `encoded ${work.encodedBytes} bytes`);
    }
  });

  it('counts the lines of a long failure reason and stderr tail no further than the diagnostics keep', () => {
    const summary = failed('r\n'.repeat(HUGE / 2), 's\n'.repeat(HUGE / 2));
    for (const format of [() => formatNotification(summary), () => formatRunResult(summary).text]) {
      const work = observe(format);
      assert.ok(work.scanned <= 4 * MAX_OUTPUT_BYTES, `scanned ${work.scanned} code units`);
      assert.ok(work.codePoints <= 4 * MAX_OUTPUT_BYTES, `measured ${work.codePoints} code points`);
    }
  });

  it('stops counting lines once a failure reason exceeds the line budget', () => {
    const summary = failed(`${'\n'.repeat(MAX_OUTPUT_LINES / 2)}${'r'.repeat(HUGE)}`, '');
    for (const format of [() => formatNotification(summary), () => formatRunResult(summary).text]) {
      const work = observe(format);
      assert.ok(work.scanned <= 4 * MAX_OUTPUT_BYTES, `scanned ${work.scanned} code units`);
    }
  });

  it('keeps output well-formed when the input holds lone surrogates', () => {
    const text = `a\ud83db${'x'.repeat(MAX_OUTPUT_BYTES)}`;
    assert.ok(truncateOutput(text, '/s').text.isWellFormed());
    assert.ok(truncateOutput('a\ud83db', '/s').text.isWellFormed());
  });
});

describe('transcript activity', () => {
  const assistantEnd = (content: unknown) => ({ type: 'message_end', message: { role: 'assistant', content } });

  function activityOf(records: unknown[]): string[] {
    const t = createTranscript();
    for (const record of records) t.apply(record);
    return t.activity;
  }

  it('reads no more of a long assistant message than it keeps', () => {
    const text = 'w'.repeat(HUGE);
    const t = createTranscript();
    const work = observe(() =>
      t.apply(
        assistantEnd([
          { type: 'text', text },
          { type: 'text', text },
        ]),
      ),
    );
    assert.deepEqual(t.activity, ['w'.repeat(ACTIVITY_LINE_BYTES)]);
    assert.equal(t.lastAssistantText, 'w'.repeat(LAST_TEXT_BYTES));
    assert.ok(work.scanned <= 2 * LAST_TEXT_BYTES + 4 * ACTIVITY_LINE_BYTES, `scanned ${work.scanned} code units`);
  });

  it('reads no trailing whitespace that cannot change the kept line', () => {
    const t = createTranscript();
    const text = `${'a'.repeat(ACTIVITY_LINE_BYTES)}${' '.repeat(HUGE)}`;
    const work = observe(() => t.apply(assistantEnd(text)));
    assert.deepEqual(t.activity, ['a'.repeat(ACTIVITY_LINE_BYTES)]);
    assert.ok(work.scanned <= 2 * LAST_TEXT_BYTES + 4 * ACTIVITY_LINE_BYTES, `scanned ${work.scanned} code units`);

    const t2 = createTranscript();
    const args = { command: `${'c'.repeat(ACTIVITY_LINE_BYTES - 2)}${' '.repeat(HUGE)}` };
    const work2 = observe(() => t2.apply({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args }));
    assert.deepEqual(t2.activity, [`$ ${'c'.repeat(ACTIVITY_LINE_BYTES - 2)}`]);
    assert.ok(work2.scanned <= 4 * ACTIVITY_LINE_BYTES, `scanned ${work2.scanned} code units`);
  });

  it('skips leading whitespace once', () => {
    const t = createTranscript();
    const text = `${' '.repeat(HUGE)}first\nsecond`;
    const work = observe(() => t.apply(assistantEnd([{ type: 'text', text }])));
    assert.deepEqual(t.activity, ['first']);
    assert.ok(work.scanned <= HUGE + 2 * LAST_TEXT_BYTES + 4 * ACTIVITY_LINE_BYTES, `scanned ${work.scanned} code units`);

    const t2 = createTranscript();
    const args = { blank: ' '.repeat(HUGE), query: `${' '.repeat(HUGE)}q` };
    const work2 = observe(() => t2.apply({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'WebSearch', args }));
    assert.deepEqual(t2.activity, ['WebSearch q']);
    assert.ok(work2.scanned <= 2 * HUGE + 4 * ACTIVITY_LINE_BYTES, `scanned ${work2.scanned} code units`);
  });

  it('takes the first nonblank line of the message, across text blocks', () => {
    const blocks = [{ type: 'text', text: ' \n ' }, { type: 'image' }, { type: 'text', text: '  hello  \nworld' }];
    assert.deepEqual(activityOf([assistantEnd(blocks)]), ['hello']);
    assert.deepEqual(activityOf([assistantEnd('  \n\tfirst\r\nsecond')]), ['first']);
    assert.deepEqual(activityOf([assistantEnd([{ type: 'text', text: ' \n ' }])]), []);
  });

  it('trims a long line as before: trailing blanks go only when nothing follows them', () => {
    const head = 'a'.repeat(1000);
    const blanks = ' '.repeat(100);
    assert.deepEqual(activityOf([assistantEnd(`${head}${blanks}b`)]), [`${head}${' '.repeat(24)}`]);
    assert.deepEqual(activityOf([assistantEnd(`${head}${blanks}\nmore`)]), [head]);
    assert.deepEqual(activityOf([assistantEnd(`${head}${blanks}`)]), [head]);
    assert.deepEqual(
      activityOf([
        assistantEnd([
          { type: 'text', text: `${head}${blanks}` },
          { type: 'text', text: 'next' },
        ]),
      ]),
      [head],
    );
  });

  it('reads no more of a long tool argument than it keeps', () => {
    const command = `${'c'.repeat(HUGE)}\nsecond`;
    const t = createTranscript();
    const work = observe(() => t.apply({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command } }));
    assert.deepEqual(t.activity, [`$ ${'c'.repeat(ACTIVITY_LINE_BYTES - 2)}`]);
    assert.ok(work.scanned <= 4 * ACTIVITY_LINE_BYTES, `scanned ${work.scanned} code units`);

    const query = `${' '.repeat(10)}${'q'.repeat(HUGE)}`;
    const t2 = createTranscript();
    const work2 = observe(() => t2.apply({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'WebSearch', args: { query } }));
    assert.deepEqual(t2.activity, [`WebSearch ${'q'.repeat(ACTIVITY_LINE_BYTES - 10)}`]);
    assert.ok(work2.scanned <= 4 * ACTIVITY_LINE_BYTES, `scanned ${work2.scanned} code units`);
  });

  it('formats tool activity as before', () => {
    assert.equal(formatToolActivity('bash', { command: 'make  \nmore' }), '$ make');
    assert.equal(formatToolActivity('grep', { pattern: 'a\nb', path: 'src' }), 'grep /a');
    assert.equal(formatToolActivity('X', { a: '  ', b: '  value  ' }), 'X value');
    assert.equal(formatToolActivity('X', { a: '  ' }), 'X');
    assert.equal(formatToolActivity('a\nb', {}), 'a');
  });
});

describe('result previews', () => {
  const finished: AgentToolDetails = {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'Find auth code',
    status: 'completed',
    background: false,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
    turns: 1,
    model: 'stub/model',
    sessionFile: '/s/7f3a9c.jsonl',
    startedAt: 0,
    endedAt: 1,
    activity: [],
    toolCalls: 0,
  };
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n');

  it('collapses a result in one scan, and redraws it without another', () => {
    const text = lines(100_000);
    for (const details of [{ ...finished }, undefined]) {
      const input = { details, source: {}, text, isPartial: false, expanded: false, viewerHint: 'hint', now: 1 };
      let rendered = '';
      const cold = observe(() => (rendered = renderAgentResultText(input, plainTheme)));
      assert.ok(rendered.includes('line 0\nline 1\nline 2\nline 3\nline 4\n… 99995 more lines'), rendered.slice(0, 200));
      assert.ok(!rendered.includes('line 5\n'));
      assert.ok(cold.scanned <= text.length + 1024, `cold: scanned ${cold.scanned} code units`);
      const warm = observe(() => (rendered = renderAgentResultText(input, plainTheme)));
      assert.ok(warm.scanned <= 1024, `warm: scanned ${warm.scanned} code units`);
    }
  });

  it('caches the preview of each result without details, however they alternate', () => {
    const inputs = [lines(50_000), `x${lines(50_000)}`].map((text) => ({
      details: undefined,
      source: { text },
      text,
      isPartial: false,
      expanded: false,
      viewerHint: 'hint',
      now: 1,
    }));
    for (const input of inputs) renderAgentResultText(input, plainTheme);
    const warm = observe(() => {
      for (let round = 0; round < 3; round++) for (const input of inputs) renderAgentResultText(input, plainTheme);
    });
    assert.ok(warm.scanned <= 4096, `warm: scanned ${warm.scanned} code units`);
  });

  it('keeps short results and counts a single hidden line', () => {
    const input = (text: string) => ({ details: finished, text, isPartial: false, expanded: false, viewerHint: 'h', now: 1 });
    assert.ok(renderAgentResultText(input('a\nb\nc\nd\ne'), plainTheme).includes('a\nb\nc\nd\ne\nh'));
    assert.ok(renderAgentResultText(input('a\nb\nc\nd\ne\nf'), plainTheme).includes('a\nb\nc\nd\ne\n… 1 more line\nh'));
    assert.ok(renderAgentResultText(input('a\nb\nc\nd\ne\n'), plainTheme).includes('a\nb\nc\nd\ne\n… 1 more line\nh'));
  });

  const notificationDetails = {
    agentId: '7f3a9c',
    type: 'explore',
    description: 'd',
    status: 'completed' as const,
    turns: 1,
    tokens: 1,
    cost: 0,
    sessionFile: '/s/7f3a9c.jsonl',
  };
  const notification = (result: string) => `<task-notification>\n<result>${result}</result>\n</task-notification>`;
  type NotificationMessage = Parameters<typeof renderNotificationMessage>[0];
  const notificationMessage = (members: Partial<NotificationMessage>) => stub<NotificationMessage>('message', members);
  const expanded = () => stub<Parameters<typeof renderNotificationMessage>[1]>('options', { expanded: true });
  const draw = (message: NotificationMessage) => renderNotificationMessage(message, expanded(), plainPiTheme)!.render(200);

  it('decodes an expanded notification once while its content stays the same', () => {
    const message = notificationMessage({ content: notification(`a &lt; b${'x'.repeat(16_000)}`), details: notificationDetails });
    const build = () => renderNotificationMessage(message, expanded(), plainPiTheme)!;
    let component!: ReturnType<typeof build>;
    const cold = observe(() => (component = build()));
    assert.ok(component.render(200)[1].startsWith('a < b'));
    const warm = observe(() => (component = build()));
    assert.ok(component.render(200)[1].startsWith('a < b'));
    assert.ok(warm.scanned <= 1024, `warm: scanned ${warm.scanned} code units`);
    assert.ok(cold.scanned >= 16_000, `cold: scanned ${cold.scanned} code units`);
  });

  it('decodes again when the content of the message changes', () => {
    const message = notificationMessage({ content: notification('first &amp; one'), details: notificationDetails });
    assert.ok(draw(message).includes('first & one'));
    message.content = notification('second &gt; two');
    assert.ok(draw(message).includes('second > two'));
  });

  it('draws the result fallback for a notification without content', () => {
    assert.deepEqual(draw(notificationMessage({ content: undefined, details: notificationDetails })), [
      '✓ explore · d · 1 turn',
      '(result unavailable)',
      '1 turn, 1 tokens, $0.00',
    ]);
  });
});

describe('selectLabels', () => {
  it('probes each duplicate label once', () => {
    const options = Array.from({ length: 2000 }, () => 'same');
    const { has } = Set.prototype;
    let probes = 0;
    Set.prototype.has = function (this: Set<unknown>, value: unknown) {
      probes++;
      return has.call(this, value);
    };
    let labels: string[] = [];
    try {
      labels = selectLabels(options);
    } finally {
      Set.prototype.has = has;
    }
    assert.equal(labels[0], 'same');
    assert.equal(labels[1], 'same (2)');
    assert.equal(labels[1999], 'same (2000)');
    assert.ok(probes <= 3 * options.length, `${probes} probes`);
  });

  it('skips suffixes taken by other options', () => {
    assert.deepEqual(selectLabels(['a', 'a (3)', 'a', 'a', 'a', '', '']), [
      'a',
      'a (3)',
      'a (2)',
      'a (4)',
      'a (5)',
      '(empty)',
      '(empty) (2)',
    ]);
  });
});
