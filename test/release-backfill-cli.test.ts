import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  commandRunner,
  describeRelease,
  readBackfillInput,
  releaseCreateArgs,
  type BackfillRelease,
  type Run,
} from '../scripts/release-backfill.ts';

const tagged: BackfillRelease = { version: '1.1.0', tag: 'v1.1.0', notes: 'Notes.' };
const untagged: BackfillRelease = { ...tagged, target: 'abc123' };

describe('releaseCreateArgs', () => {
  const common = ['release', 'create', 'v1.1.0', '--title', 'v1.1.0', '--notes-file', '/tmp/notes.md', '--latest=false'];

  it('releases a tagged version from its tag, without a target, only when the tag exists remotely', () => {
    // Without --verify-tag, gh creates a tag missing from the remote at the default branch tip.
    assert.deepEqual(releaseCreateArgs(tagged, '/tmp/notes.md'), [...common, '--verify-tag']);
  });

  it('adds the target commit for a version without a tag', () => {
    assert.deepEqual(releaseCreateArgs(untagged, '/tmp/notes.md'), [...common, '--target', 'abc123']);
  });

  it('never lets the release become the latest one', () => {
    for (const release of [tagged, untagged]) {
      assert.ok(releaseCreateArgs(release, '/tmp/notes.md').includes('--latest=false'));
    }
  });
});

describe('describeRelease', () => {
  it('names the target only when the tag will be created', () => {
    assert.match(describeRelease(untagged), /v1\.1\.0.*abc123/);
    assert.match(describeRelease(tagged), /^v1\.1\.0/);
    assert.doesNotMatch(describeRelease(tagged), /abc123/);
  });
});

describe('readBackfillInput', () => {
  const packageJson = (version: unknown) => JSON.stringify({ name: 'pkg', version });
  const files = { changelog: '# Changelog\n', packageJson: packageJson('1.2.0') };

  const commits: Record<string, string | undefined> = {
    first: packageJson('1.0.0'),
    broken: '{ "version": ',
    unversioned: '{}',
    malformed: packageJson('1.1'),
    removed: undefined,
    last: packageJson('1.2.0'),
  };

  const fakeRun =
    (calls: string[][] = []): Run =>
    async (command, args) => {
      calls.push([command, ...args]);
      const line = [command, ...args].join(' ');
      if (line === 'git tag --list v*') return 'v1.0.0\nv1.2.0\n';
      if (line.startsWith('gh release list ')) return JSON.stringify([{ tagName: 'v1.2.0' }, { tagName: 'v1.0.0' }]);
      if (line.startsWith('git log ')) return `${Object.keys(commits).join('\n')}\n`;
      const shown = /^git show (\w+):package\.json$/.exec(line);
      const content = shown && commits[shown[1]];
      if (typeof content === 'string') return content;
      throw new Error(`Command failed: ${line}`);
    };

  it('reads the changelog, the current version, the tags and the released tags', async () => {
    const input = await readBackfillInput(fakeRun(), files);
    assert.equal(input.changelog, files.changelog);
    assert.equal(input.currentVersion, '1.2.0');
    assert.deepEqual(input.tags, ['v1.0.0', 'v1.2.0']);
    assert.deepEqual(input.releasedTags, ['v1.2.0', 'v1.0.0']);
  });

  it('asks gh for published releases only, beyond its default page of 30', async () => {
    const calls: string[][] = [];
    await readBackfillInput(fakeRun(calls), files);
    const list = calls.find((call) => call[0] === 'gh');
    assert.deepEqual(list, ['gh', 'release', 'list', '--limit', '1000', '--exclude-drafts', '--json', 'tagName']);
  });

  it('reads the first-parent history of package.json, oldest first', async () => {
    const calls: string[][] = [];
    await readBackfillInput(fakeRun(calls), files);
    assert.deepEqual(
      calls.find((call) => call[1] === 'log'),
      ['git', 'log', '--first-parent', '--reverse', '--format=%H', '--', 'package.json'],
    );
  });

  it('reads a commit whose package.json is unparsable, unversioned or missing as having no version', async () => {
    assert.deepEqual((await readBackfillInput(fakeRun(), files)).history, [
      { sha: 'first', version: '1.0.0' },
      { sha: 'broken', version: undefined },
      { sha: 'unversioned', version: undefined },
      { sha: 'malformed', version: undefined },
      { sha: 'removed', version: undefined },
      { sha: 'last', version: '1.2.0' },
    ]);
  });

  it('fails when the working tree’s package.json has no x.y.z version', async () => {
    await assert.rejects(readBackfillInput(fakeRun(), { ...files, packageJson: '{}' }), /package\.json version/);
  });

  it('fails when a listing command fails', async () => {
    const run: Run = async (command, args) => {
      if (command === 'gh') throw new Error('gh: not logged in');
      return fakeRun()(command, args);
    };
    await assert.rejects(readBackfillInput(run, files), /not logged in/);
  });
});

describe('commandRunner', () => {
  const root = new URL('..', import.meta.url);

  it('runs a command in the root and returns its output', async () => {
    assert.equal(
      await commandRunner(root)(process.execPath, ['-e', 'process.stdout.write(process.cwd())']),
      fileURLToPath(root).replace(/\/$/, ''),
    );
  });

  it('stops a command at its deadline', async () => {
    const run = commandRunner(root, { timeoutMs: 100, maxBytes: 1024 });
    await assert.rejects(run(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)']), { code: 'ETIMEDOUT' });
  });

  it('stops a command once its output passes the byte cap', async () => {
    const run = commandRunner(root, { timeoutMs: 5000, maxBytes: 1024 });
    // The command outlives the kill: a SIGKILL that lands while a Node process writes its V8 coverage at
    // exit leaves an empty coverage file, which fails the coverage report of the whole suite.
    const script = 'process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 10_000);';
    await assert.rejects(run(process.execPath, ['-e', script]), { code: 'ENOBUFS' });
  });
});
