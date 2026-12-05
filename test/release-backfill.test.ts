import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  planBackfill,
  type BackfillInput,
  type BackfillPlan,
  type BackfillRelease,
  type VersionCommit,
} from '../scripts/release-backfill.ts';
import { releaseNotes } from '../scripts/release-notes.ts';

type Entry = [version: string, body?: string];

const defaultBody = (version: string) => `### Changed\n\n- Change in ${version}.`;

const changelog = (entries: Entry[]) =>
  `# Changelog\n\n${entries.map(([version, body = defaultBody(version)]) => `## [${version}] - 2026-01-01\n\n${body}\n`).join('\n')}`;

const sha = (version: string, suffix = '') => `sha-${version}${suffix}`;

const commit = (version: string | undefined, suffix = ''): VersionCommit => ({
  sha: sha(version ?? 'none', suffix),
  version,
});

const tagsOf = (versions: string[]) => versions.map((version) => `v${version}`);

const input = (overrides: Partial<BackfillInput> = {}): BackfillInput => ({
  changelog: changelog([['1.2.0'], ['1.1.0'], ['1.0.0']]),
  currentVersion: '1.2.0',
  tags: tagsOf(['1.2.0', '1.1.0', '1.0.0']),
  releasedTags: tagsOf(['1.2.0', '1.1.0', '1.0.0']),
  history: [commit('1.0.0'), commit('1.1.0'), commit('1.2.0')],
  ...overrides,
});

const versionsOf = (plan: BackfillPlan) => plan.releases.map((release: BackfillRelease) => release.version);

const assertOneProblem = (problems: string[], pattern: RegExp) => {
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], pattern);
};

describe('planBackfill', () => {
  describe('what needs a release', () => {
    it('plans nothing when every version has a published release', () => {
      assert.deepStrictEqual(planBackfill(input()), { releases: [], problems: [] });
    });

    it('skips a version with a published release and a tag', () => {
      const plan = planBackfill(input({ tags: tagsOf(['1.2.0', '1.1.0']), releasedTags: tagsOf(['1.2.0', '1.1.0']) }));
      assert.deepEqual(versionsOf(plan), ['1.0.0']);
    });

    it('skips a version with a published release whose tag is not listed', () => {
      const plan = planBackfill(input({ tags: tagsOf(['1.2.0', '1.0.0']) }));
      assert.deepStrictEqual(plan, { releases: [], problems: [] });
    });

    it('never plans the current version, even without a tag or a release', () => {
      const plan = planBackfill(input({ tags: tagsOf(['1.1.0', '1.0.0']), releasedTags: tagsOf(['1.1.0', '1.0.0']) }));
      assert.deepStrictEqual(plan, { releases: [], problems: [] });
    });

    it('ignores tags and releases of versions that are not in the changelog', () => {
      const plan = planBackfill(
        input({
          tags: tagsOf(['1.2.0', '1.1.0', '1.0.0', '0.0.1', '0.0.2']),
          releasedTags: tagsOf(['1.2.0', '1.1.0', '1.0.0', '0.0.1']),
          history: [commit('0.0.1'), commit('0.0.2'), commit('0.0.3'), commit('1.0.0'), commit('1.1.0'), commit('1.2.0')],
        }),
      );
      assert.deepStrictEqual(plan, { releases: [], problems: [] });
    });
  });

  describe('a tagged version without a release', () => {
    it('is released from its existing tag, with no target', () => {
      const plan = planBackfill(input({ releasedTags: tagsOf(['1.2.0', '1.0.0']) }));
      assert.deepStrictEqual(plan, {
        releases: [{ version: '1.1.0', tag: 'v1.1.0', notes: defaultBody('1.1.0') }],
        problems: [],
      });
      assert.ok(!('target' in plan.releases[0]));
    });

    it('needs no commit in the history', () => {
      const plan = planBackfill(input({ releasedTags: tagsOf(['1.2.0', '1.0.0']), history: [] }));
      assert.deepEqual(plan.problems, []);
      assert.deepEqual(versionsOf(plan), ['1.1.0']);
    });
  });

  describe('a version with neither tag nor release', () => {
    const untagged = (history: VersionCommit[]) =>
      planBackfill(input({ tags: tagsOf(['1.2.0', '1.0.0']), releasedTags: tagsOf(['1.2.0', '1.0.0']), history }));

    it('targets the commit that set package.json to that version', () => {
      const plan = untagged([commit('1.0.0'), commit('1.1.0'), commit('1.2.0')]);
      assert.deepStrictEqual(plan, {
        releases: [{ version: '1.1.0', tag: 'v1.1.0', target: sha('1.1.0'), notes: defaultBody('1.1.0') }],
        problems: [],
      });
    });

    it('targets the first of several commits with that version', () => {
      const plan = untagged([commit('1.0.0'), commit('1.1.0'), commit('1.1.0', '-later'), commit('1.2.0')]);
      assert.equal(plan.releases[0].target, sha('1.1.0'));
    });

    it('targets the first appearance of a version that disappears and reappears', () => {
      const plan = untagged([
        commit('1.0.0'),
        commit('1.1.0'),
        commit(undefined),
        commit('1.0.0', '-revert'),
        commit('1.1.0', '-again'),
        commit('1.2.0'),
      ]);
      assert.equal(plan.releases[0].target, sha('1.1.0'));
    });

    it('reports the version when no commit carries it, and still plans the others', () => {
      const plan = planBackfill(
        input({
          tags: tagsOf(['1.2.0']),
          releasedTags: tagsOf(['1.2.0']),
          history: [commit('1.0.0'), commit(undefined), commit('1.2.0')],
        }),
      );
      assertOneProblem(plan.problems, /1\.1\.0/);
      assert.deepStrictEqual(plan.releases, [{ version: '1.0.0', tag: 'v1.0.0', target: sha('1.0.0'), notes: defaultBody('1.0.0') }]);
    });
  });

  describe('notes', () => {
    it('are the changelog entry body of the version', () => {
      const text = changelog([
        ['1.2.0'],
        ['1.1.0', '### Added\n\n- A tool.\n\n### Fixed\n\n- A crash.\n  Continued on a second line.'],
        ['1.0.0'],
      ]);
      const plan = planBackfill(input({ changelog: text, releasedTags: tagsOf(['1.2.0', '1.0.0']) }));
      assert.equal(plan.releases.length, 1);
      assert.equal(plan.releases[0].notes, releaseNotes(text, '1.1.0'));
    });

    it('reports a tagged version whose entry is empty, and does not release it', () => {
      const plan = planBackfill(
        input({ changelog: changelog([['1.2.0'], ['1.1.0', ''], ['1.0.0']]), releasedTags: tagsOf(['1.2.0', '1.0.0']) }),
      );
      assertOneProblem(plan.problems, /1\.1\.0/);
      assert.deepEqual(plan.releases, []);
    });

    it('reports an untagged version whose entry is empty, and still plans the others', () => {
      const plan = planBackfill(
        input({
          changelog: changelog([['1.2.0'], ['1.1.0', ''], ['1.0.0']]),
          tags: tagsOf(['1.2.0', '1.0.0']),
          releasedTags: tagsOf(['1.2.0']),
        }),
      );
      assertOneProblem(plan.problems, /1\.1\.0/);
      assert.deepEqual(versionsOf(plan), ['1.0.0']);
    });
  });

  describe('order', () => {
    it('lists releases oldest first', () => {
      const plan = planBackfill(input({ releasedTags: tagsOf(['1.2.0']) }));
      assert.deepEqual(versionsOf(plan), ['1.0.0', '1.1.0']);
    });

    it('compares versions numerically, not as text', () => {
      const versions = ['1.0.0', '0.10.0', '0.9.10', '0.9.9', '0.9.0'];
      const plan = planBackfill(
        input({
          changelog: changelog(versions.map((version): Entry => [version])),
          currentVersion: '1.0.0',
          tags: tagsOf(versions),
          releasedTags: tagsOf(['1.0.0']),
        }),
      );
      assert.deepEqual(versionsOf(plan), ['0.9.0', '0.9.9', '0.9.10', '0.10.0']);
    });

    it('does not depend on the order of the changelog', () => {
      const versions = ['0.9.0', '1.0.0', '0.10.0', '0.9.10'];
      const plan = planBackfill(
        input({
          changelog: changelog(versions.map((version): Entry => [version])),
          currentVersion: '1.0.0',
          tags: tagsOf(versions),
          releasedTags: tagsOf(['1.0.0']),
        }),
      );
      assert.deepEqual(versionsOf(plan), ['0.9.0', '0.9.10', '0.10.0']);
    });
  });

  it('repairs the gaps of a history like this repository’s', () => {
    const versions = ['0.1.0', '0.0.9', '0.0.8', '0.0.7', '0.0.6', '0.0.5', '0.0.4', '0.0.3', '0.0.2'];
    const plan = planBackfill({
      changelog: changelog(versions.map((version): Entry => [version])),
      currentVersion: '0.1.0',
      tags: tagsOf(versions.filter((version) => version !== '0.0.7')),
      releasedTags: tagsOf(['0.0.2', '0.0.6', '0.0.8', '0.0.9', '0.1.0']),
      history: versions.toReversed().map((version) => commit(version)),
    });
    assert.deepStrictEqual(plan, {
      releases: [
        { version: '0.0.3', tag: 'v0.0.3', notes: defaultBody('0.0.3') },
        { version: '0.0.4', tag: 'v0.0.4', notes: defaultBody('0.0.4') },
        { version: '0.0.5', tag: 'v0.0.5', notes: defaultBody('0.0.5') },
        { version: '0.0.7', tag: 'v0.0.7', target: sha('0.0.7'), notes: defaultBody('0.0.7') },
      ],
      problems: [],
    });
  });
});
