import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatBackgroundStarted,
  formatNotification,
  formatRunResult,
  formatUsage,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_LINES,
  truncateOutput,
  type RunSummary,
} from '../../extensions/subagents/output.ts';

const SESSION = '/home/u/.pi/agent/sessions/x/subagents/2026-01-01T00-00-00_7f3a9c.jsonl';

const summary: RunSummary = {
  agentId: '7f3a9c',
  type: 'explore',
  description: 'Find auth code',
  status: 'completed',
  turns: 14,
  tokens: 81_234,
  cost: 0.2149,
  finalText: 'Auth lives in src/auth.ts.',
  sessionFile: SESSION,
};

const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');
const SLACK = 1024;

describe('limits', () => {
  it('are 16 KiB and 500 lines', () => {
    assert.equal(MAX_OUTPUT_BYTES, 16 * 1024);
    assert.equal(MAX_OUTPUT_LINES, 500);
  });
});

describe('formatRunResult (foreground)', () => {
  it('returns the attribution line, the framed final text, a blank line, then the agent_id line', () => {
    const r = formatRunResult(summary);
    assert.equal(r.isError, false);
    assert.equal(
      r.text,
      'Result of agent 7f3a9c (explore):\n<result>\nAuth lives in src/auth.ts.\n</result>\n\nagent_id: 7f3a9c (explore, completed, 14 turns). Use SendMessage with this id to continue this agent.',
    );
  });

  it('truncates a long final text, keeping its start, ending the text block with the session file path', () => {
    const finalText = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n');
    const r = formatRunResult({ ...summary, finalText });
    const [body, idLine] = splitIdLine(r.text);
    assert.ok(body.startsWith('Result of agent 7f3a9c (explore):\n<result>\nline 1\nline 2\n'));
    assert.ok(body.endsWith(`${SESSION}\n</result>`), body.slice(-200));
    assert.ok(body.split('\n').filter((l) => /^line \d+$/.test(l)).length <= MAX_OUTPUT_LINES);
    assert.equal(idLine, 'agent_id: 7f3a9c (explore, completed, 14 turns). Use SendMessage with this id to continue this agent.');
  });

  it('notes that run_in_background was ignored in print and JSON mode', () => {
    const r = formatRunResult(summary, { backgroundIgnored: true });
    assert.equal(r.isError, false);
    assert.ok(r.text.startsWith('Result of agent 7f3a9c (explore):\n<result>\nAuth lives in src/auth.ts.'));
    assert.match(r.text, /run_in_background was ignored/);
    assert.ok(r.text.includes('agent_id: 7f3a9c (explore, completed, 14 turns).'));
  });

  it('does not mention run_in_background by default', () => {
    assert.ok(!formatRunResult(summary).text.includes('run_in_background'));
  });
});

describe('formatRunResult (failed or stopped)', () => {
  const failed: RunSummary = {
    ...summary,
    status: 'failed',
    turns: 3,
    finalText: 'Partial findings so far.',
    reason: 'Child exited with code 1.',
    stderrTail: 'Error: no credentials for provider x',
  };

  it('is an error carrying the reason, the last assistant text, and the stderr tail, in that order', () => {
    const r = formatRunResult(failed);
    assert.equal(r.isError, true);
    const iReason = r.text.indexOf('Child exited with code 1.');
    const iText = r.text.indexOf('Partial findings so far.');
    const iErr = r.text.indexOf('Error: no credentials for provider x');
    assert.ok(iReason >= 0 && iText > iReason && iErr > iText, r.text);
    assert.ok(r.text.includes('agent_id: 7f3a9c (explore, failed, 3 turns).'), r.text);
  });

  it('reports a stopped run as an error with what it produced so far', () => {
    const r = formatRunResult({ ...failed, status: 'stopped', reason: 'Stopped by the user.', stderrTail: undefined });
    assert.equal(r.isError, true);
    assert.ok(r.text.includes('Stopped by the user.'));
    assert.ok(r.text.includes('Partial findings so far.'));
    assert.ok(r.text.includes('agent_id: 7f3a9c (explore, stopped, 3 turns).'));
    assert.ok(!r.text.includes('undefined'), r.text);
  });

  it('omits empty sections without printing undefined', () => {
    const r = formatRunResult({ ...failed, finalText: '', stderrTail: '' });
    assert.equal(r.isError, true);
    assert.ok(r.text.includes('Child exited with code 1.'));
    assert.ok(!r.text.includes('undefined'), r.text);
  });

  it('bounds the result to the output limit, keeping the end of a long stderr', () => {
    const stderrTail = Array.from({ length: 20_000 }, (_, i) => `stderr ${i}`).join('\n');
    const finalText = 'x'.repeat(40 * 1024);
    const r = formatRunResult({ ...failed, finalText, stderrTail });
    assert.ok(byteLength(r.text) <= MAX_OUTPUT_BYTES + SLACK, String(byteLength(r.text)));
    assert.ok(r.text.includes('stderr 19999'));
    assert.ok(r.text.includes('Child exited with code 1.'));
    assert.ok(r.text.includes('agent_id: 7f3a9c (explore, failed, 3 turns).'));
  });
});

describe('formatBackgroundStarted', () => {
  it('matches the design text', () => {
    assert.equal(
      formatBackgroundStarted({ agentId: '7f3a9c', type: 'explore' }),
      'Started agent 7f3a9c (explore) in the background. A notification will arrive when it finishes; do not wait or poll.',
    );
  });
});

describe('formatUsage', () => {
  it('formats turns, tokens in thousands, and cost in dollars', () => {
    assert.equal(formatUsage({ turns: 14, tokens: 81_234, cost: 0.2149 }), '14 turns, 81k tokens, $0.21');
  });

  it('prints small token counts as is', () => {
    assert.equal(formatUsage({ turns: 2, tokens: 950, cost: 0 }), '2 turns, 950 tokens, $0.00');
  });
});

describe('formatNotification', () => {
  it('matches the design XML exactly', () => {
    assert.equal(
      formatNotification({ ...summary, finalText: 'Auth lives in src/auth.ts.' }),
      [
        '<task-notification>',
        '<agent_id>7f3a9c</agent_id>',
        '<type>explore</type>',
        '<description>Find auth code</description>',
        '<status>completed</status>',
        '<result>Auth lives in src/auth.ts.</result>',
        '<usage>14 turns, 81k tokens, $0.21</usage>',
        `<transcript>${SESSION}</transcript>`,
        '</task-notification>',
      ].join('\n'),
    );
  });

  it('carries the terminal status of a failed run', () => {
    const text = formatNotification({ ...summary, status: 'failed', reason: 'Child exited with code 1.' });
    assert.ok(text.includes('<status>failed</status>'));
  });

  it('bounds the result to the output limit', () => {
    const text = formatNotification({ ...summary, finalText: 'y'.repeat(200 * 1024) });
    assert.ok(byteLength(text) <= MAX_OUTPUT_BYTES + SLACK, String(byteLength(text)));
    assert.ok(text.startsWith('<task-notification>\n'));
    assert.ok(text.endsWith(`<transcript>${SESSION}</transcript>\n</task-notification>`));
  });
});

describe('truncateOutput', () => {
  it('leaves text within the limits unchanged', () => {
    const atLines = Array.from({ length: MAX_OUTPUT_LINES }, () => 'x').join('\n');
    assert.deepEqual(truncateOutput(atLines, SESSION), { text: atLines, truncated: false });
    const atBytes = 'a'.repeat(MAX_OUTPUT_BYTES);
    assert.deepEqual(truncateOutput(atBytes, SESSION), { text: atBytes, truncated: false });
  });

  it('truncates past 2,000 lines, keeping the start and ending with the session file path', () => {
    const text = Array.from({ length: MAX_OUTPUT_LINES + 1 }, (_, i) => `line ${i + 1}`).join('\n');
    const r = truncateOutput(text, SESSION);
    assert.equal(r.truncated, true);
    assert.ok(r.text.startsWith('line 1\n'));
    assert.ok(r.text.endsWith(SESSION));
    assert.ok(r.text.split('\n').filter((l) => /^line \d+$/.test(l)).length <= MAX_OUTPUT_LINES);
  });

  it('truncates past 50 KB, ending with the session file path', () => {
    const r = truncateOutput('a'.repeat(MAX_OUTPUT_BYTES + 1), SESSION);
    assert.equal(r.truncated, true);
    assert.ok(r.text.startsWith('aaaa'));
    assert.ok(r.text.endsWith(SESSION));
    assert.ok(byteLength(r.text) <= MAX_OUTPUT_BYTES + SLACK);
  });

  it('does not cut a multi-byte character in half', () => {
    const r = truncateOutput('é'.repeat(MAX_OUTPUT_BYTES), SESSION);
    assert.equal(r.truncated, true);
    assert.ok(r.text.startsWith('éé'));
    assert.ok(!r.text.includes('\uFFFD'));
    assert.ok(byteLength(r.text) <= MAX_OUTPUT_BYTES + SLACK);
  });
});

function splitIdLine(text: string): [string, string] {
  const i = text.lastIndexOf('\n\nagent_id: ');
  assert.ok(i >= 0, 'agent_id line present');
  return [text.slice(0, i), text.slice(i + 2)];
}
