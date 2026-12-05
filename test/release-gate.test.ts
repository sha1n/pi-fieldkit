import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { checkRelease, type ReleaseGateInput } from '../scripts/release-gate.ts';

const packageJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify(
    {
      name: 'pi-fieldkit',
      version: '1.2.0',
      license: 'MIT',
      scripts: { test: 'node --test' },
      pi: { extensions: ['./extensions'], skills: ['./skills'] },
      peerDependencies: { '@earendil-works/pi-coding-agent': '*', typebox: '*' },
      devDependencies: { typescript: '7.0.2' },
      ...overrides,
    },
    null,
    2,
  );

const section = (heading: string) => `${heading}\n\n### Changed\n\n- Something.\n`;

const changelogOf = (headings: string[]) => `# Changelog\n\n${headings.map(section).join('\n')}`;

const changelog = (
  entries: [version: string, date: string][] = [
    ['1.2.0', '2026-01-02'],
    ['1.1.0', '2026-01-01'],
  ],
) => changelogOf(entries.map(([version, date]) => `## [${version}] - ${date}`));

const input = (overrides: Partial<ReleaseGateInput> = {}): ReleaseGateInput => ({
  changedFiles: [],
  basePackageJson: packageJson(),
  headPackageJson: packageJson(),
  headChangelog: changelog(),
  labels: [],
  ...overrides,
});

const bumped = (overrides: Partial<ReleaseGateInput> = {}) => input({ basePackageJson: packageJson({ version: '1.1.0' }), ...overrides });

const assertOneProblem = (problems: string[], pattern: RegExp) => {
  assert.equal(problems.length, 1, JSON.stringify(problems));
  assert.match(problems[0], pattern);
};

describe('checkRelease', () => {
  describe('changelog shape', () => {
    it('accepts dated version headings in descending order', () => {
      assert.deepEqual(checkRelease(input()), []);
    });

    it('accepts a single version heading', () => {
      assert.deepEqual(checkRelease(input({ headChangelog: changelog([['1.2.0', '2026-01-02']]) })), []);
    });

    it('compares versions numerically, not as text', () => {
      const headChangelog = changelog([
        ['1.2.0', '2026-01-04'],
        ['0.10.0', '2026-01-03'],
        ['0.9.10', '2026-01-02'],
        ['0.9.9', '2026-01-01'],
      ]);
      assert.deepEqual(checkRelease(input({ headChangelog })), []);
    });

    it('ignores subheadings and the title', () => {
      const headChangelog = `${changelog()}\n### [not a version]\n\n#### Unreleased\n`;
      assert.deepEqual(checkRelease(input({ headChangelog })), []);
    });

    it('reports a version heading without a date', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1.0]']);
      assertOneProblem(checkRelease(input({ headChangelog })), /1\.1\.0/);
    });

    it('reports a heading that is not a version', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## Unreleased']);
      assertOneProblem(checkRelease(input({ headChangelog })), /Unreleased/);
    });

    it('reports a version with a leading zero', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.01.0] - 2026-01-01']);
      assertOneProblem(checkRelease(input({ headChangelog })), /1\.01\.0/);
    });

    it('reports a version that is not three numbers', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1] - 2026-01-01']);
      assertOneProblem(checkRelease(input({ headChangelog })), /\[1\.1\]/);
    });

    it('reports a date that is not YYYY-MM-DD', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1.0] - 2026-1-7']);
      assertOneProblem(checkRelease(input({ headChangelog })), /2026-1-7/);
    });

    it('reports text after the date', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1.0] - 2026-01-01 (yanked)']);
      assertOneProblem(checkRelease(input({ headChangelog })), /1\.1\.0/);
    });

    it('reports each malformed heading', () => {
      const headChangelog = changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1.0]', '## Initial']);
      assert.equal(checkRelease(input({ headChangelog })).length, 2);
    });

    it('reports a changelog without a version heading', () => {
      const problems = checkRelease(input({ headChangelog: '# Changelog\n\n### Changed\n\n- Something.\n' }));
      assertOneProblem(problems, /## \[/);
    });

    it('reports a lower version above a higher one', () => {
      const headChangelog = changelog([
        ['1.2.0', '2026-01-03'],
        ['0.0.9', '2026-01-02'],
        ['0.1.0', '2026-01-01'],
      ]);
      assertOneProblem(checkRelease(input({ headChangelog })), /0\.0\.9|0\.1\.0/);
    });

    it('reports a duplicate version', () => {
      const headChangelog = changelog([
        ['1.2.0', '2026-01-03'],
        ['1.1.0', '2026-01-02'],
        ['1.1.0', '2026-01-01'],
      ]);
      assertOneProblem(checkRelease(input({ headChangelog })), /1\.1\.0/);
    });
  });

  describe('top changelog version', () => {
    it('accepts a top heading equal to the head package version', () => {
      assert.deepEqual(checkRelease(bumped()), []);
    });

    it('reports a package version ahead of the top heading', () => {
      const problems = checkRelease(bumped({ headChangelog: changelog([['1.1.0', '2026-01-01']]) }));
      assertOneProblem(problems, /1\.2\.0/);
    });

    it('reports a top heading ahead of the package version', () => {
      const headChangelog = changelog([
        ['1.3.0', '2026-01-03'],
        ['1.2.0', '2026-01-02'],
      ]);
      assertOneProblem(checkRelease(input({ headChangelog })), /1\.3\.0/);
    });
  });

  describe('version direction', () => {
    it('accepts an unchanged version', () => {
      assert.deepEqual(checkRelease(input()), []);
    });

    it('accepts a higher version by numeric comparison', () => {
      const problems = checkRelease(
        input({
          basePackageJson: packageJson({ version: '0.9.0' }),
          headPackageJson: packageJson({ version: '0.10.0' }),
          headChangelog: changelog([
            ['0.10.0', '2026-01-02'],
            ['0.9.0', '2026-01-01'],
          ]),
        }),
      );
      assert.deepEqual(problems, []);
    });

    it('reports a head version lower than the base version', () => {
      const problems = checkRelease(
        input({
          basePackageJson: packageJson({ version: '1.3.0' }),
          headPackageJson: packageJson({ version: '1.2.0' }),
        }),
      );
      assertOneProblem(problems, /1\.3\.0/);
    });

    it('reports a head version lower than the base version by numeric comparison', () => {
      const problems = checkRelease(
        input({
          basePackageJson: packageJson({ version: '0.10.0' }),
          headPackageJson: packageJson({ version: '0.9.0' }),
          headChangelog: changelog([['0.9.0', '2026-01-01']]),
        }),
      );
      assertOneProblem(problems, /0\.10\.0/);
    });
  });

  describe('required release', () => {
    for (const path of ['extensions/footer/index.ts', 'lib/format.ts', 'skills/pi-fieldkit-help/SKILL.md']) {
      it(`reports a change to ${path} without a version bump`, () => {
        assertOneProblem(checkRelease(input({ changedFiles: [path] })), /no-release/);
      });

      it(`accepts a change to ${path} with a version bump`, () => {
        assert.deepEqual(checkRelease(bumped({ changedFiles: [path, 'package.json', 'CHANGELOG.md'] })), []);
      });
    }

    it('reports a shipped change among changes that are not shipped', () => {
      const changedFiles = ['README.md', 'test/format.test.ts', 'lib/format.ts'];
      assertOneProblem(checkRelease(input({ changedFiles })), /no-release/);
    });

    it('reports one problem for several shipped changes', () => {
      const changedFiles = ['extensions/footer/index.ts', 'lib/format.ts', 'skills/pi-fieldkit-help/SKILL.md'];
      assertOneProblem(checkRelease(input({ changedFiles })), /no-release/);
    });

    it('reports a changed peerDependencies field without a version bump', () => {
      const headPackageJson = packageJson({
        peerDependencies: { '@earendil-works/pi-coding-agent': '>=1.8.0', typebox: '*' },
      });
      assertOneProblem(checkRelease(input({ changedFiles: ['package.json'], headPackageJson })), /no-release/);
    });

    it('reports an added dependencies field without a version bump', () => {
      const headPackageJson = packageJson({ dependencies: { minimatch: '10.0.0' } });
      assertOneProblem(checkRelease(input({ changedFiles: ['package.json'], headPackageJson })), /no-release/);
    });

    it('reports a removed dependency without a version bump', () => {
      const problems = checkRelease(
        input({
          changedFiles: ['package.json'],
          basePackageJson: packageJson({ dependencies: { minimatch: '10.0.0', 'cross-spawn': '7.0.6' } }),
          headPackageJson: packageJson({ dependencies: { minimatch: '10.0.0' } }),
        }),
      );
      assertOneProblem(problems, /no-release/);
    });

    for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
      it(`reports a changed overrides field without a version bump when the package declares ${field}`, () => {
        const runtime = { [field]: field.startsWith('bundle') ? ['glob'] : { glob: '13.0.0' } };
        const basePackageJson = packageJson({ overrides: { minimatch: '11.0.10' }, ...runtime });
        const headPackageJson = packageJson({ overrides: { minimatch: '11.0.11' }, ...runtime });
        const problems = checkRelease(input({ changedFiles: ['package.json'], basePackageJson, headPackageJson }));
        assertOneProblem(problems, /package\.json "overrides"/);
      });
    }

    it('reports a changed pi field without a version bump', () => {
      const headPackageJson = packageJson({ pi: { extensions: ['./extensions'], skills: [] } });
      assertOneProblem(checkRelease(input({ changedFiles: ['package.json'], headPackageJson })), /no-release/);
    });

    it('accepts a changed package field with a version bump', () => {
      const basePackageJson = packageJson({ version: '1.1.0', peerDependencies: { typebox: '*' } });
      assert.deepEqual(checkRelease(input({ changedFiles: ['package.json', 'CHANGELOG.md'], basePackageJson })), []);
    });

    it('accepts a shipped change without a version bump under the no-release label', () => {
      const problems = checkRelease(input({ changedFiles: ['lib/format.ts'], labels: ['dependencies', 'no-release'] }));
      assert.deepEqual(problems, []);
    });

    it('accepts a changed package field without a version bump under the no-release label', () => {
      const headPackageJson = packageJson({ dependencies: { minimatch: '10.0.0' } });
      const problems = checkRelease(input({ changedFiles: ['package.json'], headPackageJson, labels: ['no-release'] }));
      assert.deepEqual(problems, []);
    });

    it('does not treat other labels as the escape', () => {
      const problems = checkRelease(input({ changedFiles: ['lib/format.ts'], labels: ['dependencies', 'release'] }));
      assertOneProblem(problems, /no-release/);
    });
  });

  describe('changes that are not shipped', () => {
    for (const path of [
      'test/format.test.ts',
      'test/extensions/footer.test.ts',
      'scripts/release-gate.ts',
      'docs/lib/notes.md',
      '.github/workflows/ci.yml',
      'README.md',
      'CHANGELOG.md',
      'AGENTS.md',
      'package-lock.json',
      'tsconfig.json',
    ]) {
      it(`accepts a change to ${path} without a version bump`, () => {
        assert.deepEqual(checkRelease(input({ changedFiles: [path] })), []);
      });
    }

    for (const path of ['extensions-notes.md', 'library/x.ts', 'skills.md', 'libs/format.ts']) {
      it(`accepts a change to ${path}, which only resembles a shipped directory`, () => {
        assert.deepEqual(checkRelease(input({ changedFiles: [path] })), []);
      });
    }

    it('accepts package.json changes limited to devDependencies, scripts and license', () => {
      const headPackageJson = packageJson({
        devDependencies: { typescript: '7.0.3', '@types/node': '26.6.11' },
        scripts: { test: 'node --test', typecheck: 'tsc --noEmit -p .' },
        license: 'Apache-2.0',
      });
      const problems = checkRelease(input({ changedFiles: ['package.json', 'package-lock.json'], headPackageJson }));
      assert.deepEqual(problems, []);
    });

    const overridden = (version: string, fields: Record<string, unknown> = {}) =>
      packageJson({ overrides: { minimatch: version }, ...fields });
    const overridesChanges: [name: string, base: string, head: string][] = [
      ['an added', packageJson(), overridden('11.0.10')],
      ['a changed', overridden('11.0.10'), overridden('11.0.11')],
      ['a removed', overridden('11.0.10'), packageJson()],
    ];
    for (const [name, basePackageJson, headPackageJson] of overridesChanges) {
      it(`accepts ${name} overrides field without a version bump while there are no runtime dependencies`, () => {
        const problems = checkRelease(input({ changedFiles: ['package.json', 'package-lock.json'], basePackageJson, headPackageJson }));
        assert.deepEqual(problems, []);
      });
    }

    it('accepts a changed overrides field beside an empty dependencies field', () => {
      const basePackageJson = overridden('11.0.10', { dependencies: {} });
      const headPackageJson = overridden('11.0.11', { dependencies: {} });
      assert.deepEqual(checkRelease(input({ changedFiles: ['package.json'], basePackageJson, headPackageJson })), []);
    });

    it('accepts a version bump without shipped changes', () => {
      assert.deepEqual(checkRelease(bumped({ changedFiles: ['package.json', 'CHANGELOG.md', 'README.md'] })), []);
    });
  });

  describe('checks that apply to every change', () => {
    it('reports a malformed changelog under the no-release label', () => {
      const problems = checkRelease(
        input({
          changedFiles: ['lib/format.ts'],
          labels: ['no-release'],
          headChangelog: changelogOf(['## [1.2.0] - 2026-01-02', '## [1.1.0]']),
        }),
      );
      assertOneProblem(problems, /1\.1\.0/);
    });

    it('reports a top heading that differs from the package version under the no-release label', () => {
      const headChangelog = changelog([
        ['1.3.0', '2026-01-03'],
        ['1.2.0', '2026-01-02'],
      ]);
      assertOneProblem(checkRelease(input({ labels: ['no-release'], headChangelog })), /1\.3\.0/);
    });

    it('reports a lowered version under the no-release label', () => {
      const problems = checkRelease(
        input({
          changedFiles: ['lib/format.ts'],
          labels: ['no-release'],
          basePackageJson: packageJson({ version: '1.3.0' }),
        }),
      );
      assertOneProblem(problems, /1\.3\.0/);
    });

    it('reports independent violations separately', () => {
      const problems = checkRelease(
        input({
          changedFiles: ['extensions/footer/index.ts'],
          headChangelog: changelog([
            ['1.3.0', '2026-01-04'],
            ['1.1.0', '2026-01-03'],
            ['1.1.0', '2026-01-02'],
          ]),
        }),
      );
      assert.equal(problems.length, 3, JSON.stringify(problems));
      assert.ok(problems.some((problem: string) => /no-release/.test(problem)));
      assert.ok(problems.some((problem: string) => /1\.3\.0/.test(problem)));
      assert.ok(problems.some((problem: string) => /1\.1\.0/.test(problem)));
    });
  });

  describe('first release, a base without package.json', () => {
    const first = (overrides: Partial<ReleaseGateInput> = {}) =>
      input({ basePackageJson: undefined, changedFiles: ['extensions/foo.ts', 'package.json'], ...overrides });

    it('accepts shipped changes when the changelog has an entry for the head version', () => {
      assert.deepEqual(checkRelease(first()), []);
    });

    it('reports a changelog without an entry for the head version', () => {
      assertOneProblem(checkRelease(first({ headChangelog: changelog([['1.1.0', '2026-01-01']]) })), /1\.1\.0.*1\.2\.0/);
    });

    it('reports a changelog without a version heading', () => {
      assertOneProblem(checkRelease(first({ headChangelog: '# Changelog\n' })), /no "## \[x\.y\.z\] - YYYY-MM-DD" heading/);
    });

    it('reports a head version that is not x.y.z', () => {
      assertOneProblem(checkRelease(first({ headPackageJson: packageJson({ version: '1.2' }) })), /must have the form x\.y\.z/);
    });
  });

  it("accepts the repository's own package.json and CHANGELOG.md", () => {
    const root = new URL('..', import.meta.url);
    const real = readFileSync(new URL('package.json', root), 'utf8');
    const realChangelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8');
    const problems = checkRelease({
      changedFiles: [],
      basePackageJson: real,
      headPackageJson: real,
      headChangelog: realChangelog,
      labels: [],
    });
    assert.deepEqual(problems, []);
  });
});
