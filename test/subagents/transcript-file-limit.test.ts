import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerViewerStubs } from './fixtures/viewer-stubs.ts';

registerViewerStubs();
const { MAX_TRANSCRIPT_FILE_BYTES } = await import('../../extensions/subagents/ui/viewer.ts');

describe('the largest session file the viewer loads or a resume accepts', () => {
  it('is 64 MiB', () => {
    assert.equal(MAX_TRANSCRIPT_FILE_BYTES, 64 * 1024 * 1024);
  });
});
