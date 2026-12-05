import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatRunResult, MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, type RunSummary } from '../../extensions/subagents/output.ts';

const NOTE = /run_in_background was ignored/;

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    agentId: 'abc123',
    type: 'explore',
    description: 'Find auth code',
    status: 'failed',
    turns: 3,
    tokens: 1200,
    cost: 0.01,
    finalText: 'partial answer',
    sessionFile: '/tmp/sessions/abc123.jsonl',
    reason: 'the child exited with code 1',
    stderrTail: 'boom',
    ...overrides,
  };
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const lines = (text: string) => text.split('\n').length;

describe('formatRunResult: forced-foreground note on failed and stopped runs', () => {
  for (const status of ['failed', 'stopped'] as const) {
    it(`includes the ignored-background note for a ${status} run`, () => {
      const result = formatRunResult(summary({ status }), { backgroundIgnored: true });
      assert.equal(result.isError, true);
      assert.match(result.text, NOTE);
    });

    it(`keeps a ${status} run with the note within 50 KB and 2,000 lines`, () => {
      const finalText = Array.from({ length: 5_000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
      const stderrTail = Array.from({ length: 400 }, (_, i) => `err ${i}`).join('\n');
      const result = formatRunResult(summary({ status, finalText, stderrTail }), { backgroundIgnored: true });
      assert.match(result.text, NOTE);
      assert.ok(bytes(result.text) <= MAX_OUTPUT_BYTES, `bytes ${bytes(result.text)}`);
      assert.ok(lines(result.text) <= MAX_OUTPUT_LINES, `lines ${lines(result.text)}`);
    });
  }

  it('omits the note when background was not ignored', () => {
    assert.doesNotMatch(formatRunResult(summary()).text, NOTE);
  });
});
