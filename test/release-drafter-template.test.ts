import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readFileBelow } from './helpers/scan.ts';

const ROOT = join(import.meta.dirname, '..');
const CONFIG = '.github/release-drafter.yml';
const CONFIG_MAX_BYTES = 64 * 1024;

// A formatting guard on the config text, not YAML validation. The release workflow passes the changelog entry as
// Release Drafter's `header` input, which the Actions toolkit trims and Release Drafter prepends to the template as
// is, so the template's literal block has to open with two empty lines to put a blank line before its heading.
describe('release drafter template formatting', () => {
  it('opens the template block with the blank lines that separate the changelog header from "## Pull requests"', async () => {
    const lines = (await readFileBelow(ROOT, CONFIG, CONFIG_MAX_BYTES)).split('\n');
    const start = lines.indexOf('template: |');
    assert.ok(start >= 0, `${CONFIG} has no "template: |" line`);
    assert.deepEqual(lines.slice(start + 1, start + 4), ['', '', '  ## Pull requests']);
  });
});
