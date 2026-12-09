import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTranscript } from '../../extensions/subagents/transcript.ts';

/** pi-ai's `StopReason` (`@earendil-works/pi-ai/dist/types.d.ts:338` in pi 1.8.0); no other value is kept. */
const STOP_REASONS = ['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'] as const;

const ended = (stopReason: unknown, errorMessage?: unknown) => ({
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: 'answer' }],
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  },
});

describe('the last stop reason is one of pi-ai StopReason', () => {
  it('keeps every StopReason value', () => {
    for (const reason of STOP_REASONS) {
      const transcript = createTranscript();
      transcript.apply(ended(reason));
      assert.equal(transcript.lastStopReason, reason);
    }
  });

  it('keeps no unrecognized stop reason, however it is spelled or sized', () => {
    const invalid = [
      'Error',
      'error ',
      ' stop',
      'STOP',
      'tool_use',
      'toolUse\u0000',
      '',
      'x'.repeat(1024 * 1024),
      `error${'e'.repeat(64 * 1024)}`,
    ];
    for (const reason of invalid) {
      const transcript = createTranscript();
      transcript.apply(ended('error'));
      transcript.apply(ended(reason));
      assert.equal(transcript.lastStopReason, undefined, `stop reason ${JSON.stringify(reason.slice(0, 16))} (${reason.length} chars)`);
    }
  });
});

describe('releasing a transcript drops its stop metadata', () => {
  for (const dropOutput of [false, true]) {
    it(`clears the last stop reason and error message on release(${dropOutput})`, () => {
      const transcript = createTranscript();
      transcript.apply(ended('error', `the provider failed: ${'d'.repeat(16 * 1024)}`));
      assert.equal(transcript.lastStopReason, 'error');
      assert.ok(transcript.lastErrorMessage?.startsWith('the provider failed: '));
      transcript.release(dropOutput);
      assert.equal(transcript.lastStopReason, undefined);
      assert.equal(transcript.lastErrorMessage, undefined);
    });
  }
});
