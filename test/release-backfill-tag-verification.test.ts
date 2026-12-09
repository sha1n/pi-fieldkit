import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { type ReleaseSandbox, releaseSandbox } from './helpers/release-sandbox.ts';

const sandboxes: ReleaseSandbox[] = [];
after(() => {
  for (const sandbox of sandboxes) sandbox.cleanup();
});

const entry = (version: string) => `## [${version}] - 2026-01-01\n\n- Change in ${version}.\n`;

/**
 * A repository whose first-parent history sets package.json to 1.0.0, then 1.1.0 (twice), then 1.2.0, the current
 * version. Only v1.0.0 has a published release, so v1.1.0 is the one to backfill.
 */
function repository(versions = ['1.0.0', '1.1.0', '1.1.0', '1.2.0']) {
  const sandbox = releaseSandbox('release-backfill-tags-');
  sandboxes.push(sandbox);
  const commits: string[] = [];
  for (const [i, version] of versions.entries()) {
    writeFileSync(join(sandbox.root, 'package.json'), `${JSON.stringify({ name: 'pkg', version, n: i })}\n`);
    sandbox.git('add', 'package.json');
    commits.push(sandbox.commit(`chore: version ${version}`));
  }
  writeFileSync(join(sandbox.root, 'CHANGELOG.md'), `# Changelog\n\n${entry('1.2.0')}\n${entry('1.1.0')}\n${entry('1.0.0')}`);
  const backfill = (args: string[] = []) => sandbox.run('release-backfill.ts', args, { GH_STUB_LIST_OUT: '[{"tagName":"v1.0.0"}]' });
  return { sandbox, commits, backfill };
}

const creates = (sandbox: ReleaseSandbox) => sandbox.ghCalls().filter((call) => call.startsWith('release create '));
const createOf = (sandbox: ReleaseSandbox, tag: string) => creates(sandbox).filter((call) => call.startsWith(`release create ${tag} `));

const MISMATCH = 'v1.1.0 is tagged at a commit other than the first one with package.json at version 1.1.0; it was not released.';
const NO_COMMIT = 'v1.1.0 has a tag, but no commit has package.json at version 1.1.0; it was not released.';

describe('release backfill: existing tags', () => {
  it('releases a lightweight tag at the commit that set the version, requiring the tag to exist remotely', () => {
    const { sandbox, commits, backfill } = repository();
    sandbox.git('tag', 'v1.1.0', commits[1]);
    const result = backfill();
    assert.equal(result.status, 0, result.stderr);
    const [create] = createOf(sandbox, 'v1.1.0');
    assert.ok(create, JSON.stringify(sandbox.ghCalls()));
    assert.ok(create.split(' ').includes('--verify-tag'), create);
    assert.ok(!create.split(' ').includes('--target'), create);
  });

  it('peels an annotated tag to its commit before comparing', () => {
    const { sandbox, commits, backfill } = repository();
    sandbox.git('tag', '-a', '-m', 'Release 1.1.0', 'v1.1.0', commits[1]);
    const result = backfill();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(createOf(sandbox, 'v1.1.0').length, 1);
    assert.ok(createOf(sandbox, 'v1.1.0')[0].split(' ').includes('--verify-tag'));
  });

  for (const [label, at] of [
    ['a later commit with another version', 3],
    ['an earlier commit with another version', 0],
    ['a later commit with the same version', 2],
  ] as const) {
    it(`refuses a lightweight tag at ${label}`, () => {
      const { sandbox, commits, backfill } = repository();
      sandbox.git('tag', 'v1.1.0', commits[at]);
      const result = backfill();
      assert.equal(result.status, 1);
      assert.deepEqual(creates(sandbox), []);
      assert.ok(result.stderr.split('\n').includes(MISMATCH), result.stderr);
    });
  }

  it('refuses an annotated tag whose commit is not the one that set the version', () => {
    const { sandbox, commits, backfill } = repository();
    sandbox.git('tag', '-a', '-m', 'Release 1.1.0', 'v1.1.0', commits[3]);
    const result = backfill();
    assert.equal(result.status, 1);
    assert.deepEqual(creates(sandbox), []);
    assert.ok(result.stderr.split('\n').includes(MISMATCH), result.stderr);
  });

  it('refuses a tag when no commit has package.json at its version', () => {
    const { sandbox, commits, backfill } = repository(['1.0.0', '1.2.0']);
    sandbox.git('tag', 'v1.1.0', commits[0]);
    const result = backfill();
    assert.equal(result.status, 1);
    assert.deepEqual(creates(sandbox), []);
    assert.ok(result.stderr.split('\n').includes(NO_COMMIT), result.stderr);
  });

  it('refuses a mismatched tag in a dry run too', () => {
    const { sandbox, commits, backfill } = repository();
    sandbox.git('tag', 'v1.1.0', commits[3]);
    const result = backfill(['--dry-run']);
    assert.equal(result.status, 1);
    assert.deepEqual(creates(sandbox), []);
    assert.ok(result.stderr.split('\n').includes(MISMATCH), result.stderr);
  });

  it('still releases the other versions when one tag is refused', () => {
    const { sandbox, commits, backfill } = repository(['1.0.0', '1.1.0', '1.2.0', '1.3.0']);
    writeFileSync(
      join(sandbox.root, 'CHANGELOG.md'),
      `# Changelog\n\n${entry('1.3.0')}\n${entry('1.2.0')}\n${entry('1.1.0')}\n${entry('1.0.0')}`,
    );
    sandbox.git('tag', 'v1.1.0', commits[2]);
    sandbox.git('tag', 'v1.2.0', commits[2]);
    const result = backfill();
    assert.equal(result.status, 1);
    assert.deepEqual(createOf(sandbox, 'v1.1.0'), []);
    assert.equal(createOf(sandbox, 'v1.2.0').length, 1);
    assert.ok(createOf(sandbox, 'v1.2.0')[0].split(' ').includes('--verify-tag'));
  });

  it('creates a missing tag at the commit that set the version, without --verify-tag', () => {
    const { sandbox, commits, backfill } = repository();
    const result = backfill();
    assert.equal(result.status, 0, result.stderr);
    const [create] = createOf(sandbox, 'v1.1.0');
    assert.ok(create, JSON.stringify(sandbox.ghCalls()));
    const args = create.split(' ');
    assert.equal(args[args.indexOf('--target') + 1], commits[1]);
    assert.ok(!args.includes('--verify-tag'), create);
  });
});
