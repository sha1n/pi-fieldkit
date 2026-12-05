import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/pr-title.ts', import.meta.url));

const run = (env: Record<string, string>) => spawnSync(process.execPath, [script], { encoding: 'utf8', env });

describe('pr-title CLI', () => {
  it('passes on a valid PR_TITLE', () => {
    const result = run({ PR_TITLE: 'fix(footer): keep the label on one line' });
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0);
  });

  it('fails with the problem on an invalid PR_TITLE', () => {
    const result = run({ PR_TITLE: 'Bump typescript from 7.0.1 to 7.0.2' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /type\(scope\): summary/);
  });

  it('fails when PR_TITLE is not set', () => {
    const result = run({});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PR_TITLE is not set/);
  });

  for (const title of ['chore(deps): bump typescript from 7.0.1 to 7.0.2', 'ci(deps): bump the actions group with 2 updates']) {
    it(`passes on the Dependabot title "${title}"`, () => {
      assert.equal(run({ PR_TITLE: title }).status, 0);
    });
  }
});
