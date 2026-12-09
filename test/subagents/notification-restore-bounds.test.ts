import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Worker } from 'node:worker_threads';
import type { RunSummary } from '../../extensions/subagents/output.ts';
import { plainPiTheme, registerPiStubs } from './fixtures/pi-stubs.ts';

registerPiStubs();
const { MAX_OUTPUT_BYTES, formatNotification } = await import('../../extensions/subagents/output.ts');
const render = await import('../../extensions/subagents/ui/render.ts');
const { renderNotificationMessage } = render;

// A restored `subagent-notification` entry is read back from the session file: its content and details are
// untrusted, and the writer's cap on the content does not bind what the file holds.
const RESULT_FALLBACK = '(result unavailable)';
const DETAILS = {
  agentId: '7f3a9c',
  type: 'explore',
  description: 'd',
  status: 'completed',
  turns: 2,
  tokens: 1,
  cost: 0,
  sessionFile: '/s/7f3a9c.jsonl',
} as const;
const HEAD = '✓ explore · d · 2 turns';
const USAGE = '2 turns, 1 tokens, $0.00';
const FALLBACK_LINES = [HEAD, RESULT_FALLBACK, USAGE];

/** Lines with long ones shortened, so that a failure message stays readable. */
const brief = (lines: readonly string[] | null) =>
  lines?.map((line) => (line.length > 80 ? `${line.slice(0, 40)}… (${line.length} code units)` : line)) ?? null;

const notification = (result: string) => `<task-notification>\n<result>${result}</result>\n</task-notification>`;

function draw(content: unknown, expanded = true): readonly string[] {
  const message = { role: 'custom', customType: 'subagent-notification', content, display: true, details: DETAILS, timestamp: 0 };
  const component = renderNotificationMessage(message as never, { expanded } as never, plainPiTheme);
  assert.ok(component, 'the notification renders');
  return component.render(200);
}

/** A notification of exactly `length` code units whose result is filled with `x`. */
function notificationOfLength(length: number): string {
  const skeleton = notification('');
  return notification('x'.repeat(length - skeleton.length));
}

const SCANS = ['indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith'] as const;
const REGEX_USES = ['match', 'matchAll', 'search', 'replace', 'replaceAll', 'split'] as const;

interface ContentWork {
  /** Calls of the plain substring searches on the content. */
  searches: number;
  /** Code units of the content read by those searches or by whole-string operations. */
  scanned: number;
  /** Regular expression matches run over the whole content, and whole-content replaces or splits. */
  regexUses: string[];
}

/** What `fn` did to the string `content`: searches, code units scanned, and regular expressions run over it. */
function observeContent(content: string, fn: () => void): ContentWork {
  const work: ContentWork = { searches: 0, scanned: 0, regexUses: [] };
  const restore: Array<() => void> = [];
  const proto = String.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const key of SCANS) {
    const original = proto[key]!;
    proto[key] = function (this: string, ...args: unknown[]) {
      const result = original.apply(this, args);
      if (this === content) {
        work.searches++;
        work.scanned += content.length;
      }
      return result;
    };
    restore.push(() => (proto[key] = original));
  }
  for (const key of REGEX_USES) {
    const original = proto[key]!;
    proto[key] = function (this: string, ...args: unknown[]) {
      if (this === content) {
        work.regexUses.push(`String#${key}`);
        work.scanned += content.length;
      }
      return original.apply(this, args);
    };
    restore.push(() => (proto[key] = original));
  }
  const regexProto = RegExp.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const key of ['exec', 'test'] as const) {
    const original = regexProto[key]!;
    regexProto[key] = function (this: RegExp, ...args: unknown[]) {
      if (args[0] === content) {
        work.regexUses.push(`RegExp#${key}`);
        work.scanned += content.length;
      }
      return original.apply(this, args);
    };
    restore.push(() => (regexProto[key] = original));
  }
  try {
    fn();
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  return work;
}

describe('restored notification content is checked before it is parsed', () => {
  it('caps the content at the bound of the notifications the writer produces', () => {
    assert.equal((render as Record<string, unknown>).MAX_NOTIFICATION_CONTENT_LENGTH, MAX_OUTPUT_BYTES);
  });

  it('keeps the largest notifications the writer produces within the cap, and renders their result', () => {
    const big = '<&>'.repeat(100_000);
    const summary = {
      agentId: 'a1',
      type: 't'.repeat(5_000),
      description: big,
      turns: 1,
      tokens: 1,
      cost: 0,
      sessionFile: `/s/${'p'.repeat(50_000)}.jsonl`,
      reason: big,
      stderrTail: big,
      finalText: big,
    } as unknown as RunSummary;
    for (const status of ['completed', 'failed'] as const) {
      const content = formatNotification({ ...summary, status });
      assert.ok(content.length <= MAX_OUTPUT_BYTES, `${status}: ${content.length} code units`);
      const lines = draw(content);
      assert.notEqual(lines[1], RESULT_FALLBACK, status);
      assert.ok(lines.join('\n').includes('<&><&>'), `${status}: the decoded result is drawn`);
    }
  });

  it('renders the result of a notification exactly at the cap', () => {
    const content = notificationOfLength(MAX_OUTPUT_BYTES);
    assert.equal(content.length, MAX_OUTPUT_BYTES);
    const lines = draw(content);
    assert.equal(lines.length, 3);
    assert.equal(lines[1], 'x'.repeat(MAX_OUTPUT_BYTES - notification('').length));
  });

  it('renders the fallback for a notification one code unit over the cap, without scanning it', () => {
    const content = notificationOfLength(MAX_OUTPUT_BYTES + 1);
    let lines: readonly string[] = [];
    const work = observeContent(content, () => (lines = draw(content)));
    assert.deepEqual(brief(lines), FALLBACK_LINES);
    assert.equal(work.scanned, 0, `scanned ${work.scanned} code units: ${work.regexUses.join(', ')}`);
  });

  it('renders the fallback for content that is not a string', () => {
    const valid = notification('done');
    for (const content of [undefined, null, 42, { text: valid }, [{ type: 'text', text: valid }]]) {
      assert.deepEqual(draw(content), FALLBACK_LINES, JSON.stringify(content));
    }
  });

  it('renders the fallback when the result delimiters are missing or out of order', () => {
    for (const content of [
      '<task-notification>\n</task-notification>',
      '<result>never closed',
      'never opened</result>',
      '</result>reversed<result>',
      '<result'.repeat(100),
    ]) {
      assert.deepEqual(draw(content), FALLBACK_LINES, JSON.stringify(content));
    }
  });

  it('draws no result line for the empty result of a run that wrote no final text', () => {
    assert.deepEqual(draw(notification('')), [HEAD, USAGE]);
  });

  it('keeps the result between the first opening and the last closing delimiter', () => {
    assert.deepEqual(draw(`<result>a</result>\n<result>b</result>`), [HEAD, 'a</result>', '<result>b', USAGE]);
  });

  it('locates the delimiters with a fixed number of substring searches and no regular expression over the content', () => {
    const OPEN = '<result>';
    const content = OPEN.repeat(MAX_OUTPUT_BYTES / OPEN.length);
    assert.equal(content.length, MAX_OUTPUT_BYTES);
    let lines: readonly string[] = [];
    const work = observeContent(content, () => (lines = draw(content)));
    assert.deepEqual(brief(lines), FALLBACK_LINES);
    assert.deepEqual(work.regexUses, []);
    assert.ok(work.searches <= 4, `${work.searches} searches of the content`);
  });
});

describe('crafted restored notifications render within a deadline', () => {
  const DEADLINE_MS = 10_000;
  const RENDER_BOUND_MS = 500;

  it('renders repeated opening delimiters without a closing one at the cap, 4x the cap and 1 MiB as the fallback', async () => {
    const lengths = [MAX_OUTPUT_BYTES, 4 * MAX_OUTPUT_BYTES, 1024 * 1024];
    const worker = new Worker(new URL('./fixtures/notification-render-worker.ts', import.meta.url), {
      workerData: { lengths, details: DETAILS },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        new Promise<Array<{ length: number; lines: string[] | null; ms: number }>>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`the renderer did not finish within ${DEADLINE_MS} ms`)), DEADLINE_MS);
        }),
      ]);
      assert.deepEqual(
        results.map((r) => r.length),
        lengths,
      );
      for (const result of results) {
        assert.deepEqual(brief(result.lines), FALLBACK_LINES, `${result.length} code units`);
        assert.ok(result.ms < RENDER_BOUND_MS, `${result.length} code units rendered in ${Math.round(result.ms)} ms`);
      }
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });
});
