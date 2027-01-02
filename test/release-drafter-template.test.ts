import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readFileBelow } from './helpers/scan.ts';

const ROOT = join(import.meta.dirname, '..');
const CONFIG = '.github/release-drafter.yml';
const CONFIG_MAX_BYTES = 64 * 1024;

// A top-level change-entry template key with its value, including the indented or blank lines of a block value.
const CHANGE_ENTRY_TEMPLATE = /^(?:change|pr|commit|issue)-template:.*(?:\n(?:[ \t].*)?)*/gm;
// Every variable that Release Drafter v8.1.0 (a8c0645c9a394340fc4c35b945a4c5d227fd82da) refuses in those templates, as
// listed by validateParsedConfig in its packages/core/src/config/merge-input-and-config.ts.
const REMOVED_VARIABLE = /\$(?:CATEGORY|TITLE|NUMBERS|NUMBER|AUTHORS|AUTHOR|AUTHOR_URL|BODY|URL|BASE_REF_NAME|HEAD_REF_NAME)\b/g;

function removedVariables(config: string): string[] {
  return (config.match(CHANGE_ENTRY_TEMPLATE) ?? []).flatMap((template) => template.match(REMOVED_VARIABLE) ?? []);
}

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

// Release Drafter fails the release workflow when a change-entry template uses a variable it removed in v8.
describe('release drafter change-entry template variables', () => {
  it('uses no variable that Release Drafter v8 removed', async () => {
    const config = await readFileBelow(ROOT, CONFIG, CONFIG_MAX_BYTES);
    assert.match(config, /^change-template:/m, `${CONFIG} has no "change-template:" line`);
    assert.deepEqual(removedVariables(config), [], `${CONFIG} uses variables that Release Drafter v8 removed`);
  });

  it('finds removed variables in every change-entry template, in inline and block values', () => {
    for (const key of ['change-template', 'pr-template', 'commit-template', 'issue-template']) {
      assert.deepEqual(removedVariables(`${key}: '- $TITLE (#$NUMBER)'\n`), ['$TITLE', '$NUMBER'], key);
      assert.deepEqual(removedVariables(`${key}: |\n  - $TITLE\n\n  $AUTHOR_URL\n`), ['$TITLE', '$AUTHOR_URL'], key);
    }
  });

  it('accepts namespaced variables and ignores other templates', () => {
    assert.deepEqual(removedVariables("change-template: '- $CHANGE_TITLE ($CHANGE_REFERENCE)'\n"), []);
    assert.deepEqual(removedVariables("change-template: '- $CHANGE_TITLE'\nchange-author-template: '$AUTHOR'\n"), []);
  });
});
