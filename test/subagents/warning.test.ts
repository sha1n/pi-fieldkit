import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deliverWarning } from '../../extensions/subagents/warning.ts';

describe('deliverWarning (#29)', () => {
  it('shows the warning in the UI when one is active', () => {
    const shown: string[] = [];
    const written: string[] = [];
    deliverWarning(
      'process 1 may still be running',
      (message) => shown.push(message),
      (text) => written.push(text),
    );
    assert.deepEqual(shown, ['process 1 may still be running']);
    assert.deepEqual(written, []);
  });

  it('writes the warning to stderr without a UI, as in headless or RPC mode', () => {
    const written: string[] = [];
    deliverWarning('process 1 may still be running', undefined, (text) => written.push(text));
    assert.deepEqual(written, ['[subagents] process 1 may still be running\n']);
  });
});
