import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { releaseNotes } from '../scripts/release-notes.ts';

const script = fileURLToPath(new URL('../scripts/release-notes.ts', import.meta.url));
const root = fileURLToPath(new URL('..', import.meta.url));

const CHANGELOG = `# Changelog

## [1.2.0] - 2026-01-02

### Added

- New thing.

## [1.1.10]

### Fixed

- Old fix.

## [1.1.1] - 2026-01-01

## [1.0.0]

- First.
`;

describe('releaseNotes', () => {
  it("returns a version's section body without its heading", () => {
    assert.equal(releaseNotes(CHANGELOG, '1.2.0'), '### Added\n\n- New thing.');
  });

  it('accepts a heading without a date and ends at the next version heading', () => {
    assert.equal(releaseNotes(CHANGELOG, '1.1.10'), '### Fixed\n\n- Old fix.');
  });

  it('reads the last section to the end of the file', () => {
    assert.equal(releaseNotes(CHANGELOG, '1.0.0'), '- First.');
  });

  it('matches the version exactly, not as a prefix or a pattern', () => {
    assert.equal(releaseNotes(CHANGELOG, '1.1.1'), undefined);
    assert.equal(releaseNotes(CHANGELOG, '1.1'), undefined);
    assert.equal(releaseNotes(CHANGELOG, '1.2.0'.replace('.', '?')), undefined);
  });

  it('returns undefined for a missing version', () => {
    assert.equal(releaseNotes(CHANGELOG, '9.9.9'), undefined);
  });
});

describe('release-notes CLI', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });

  it("prints the package version's notes by default", () => {
    const { version } = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
    const changelog = readFileSync(`${root}/CHANGELOG.md`, 'utf8');
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, `${releaseNotes(changelog, version)}\n`);
  });

  it('prints the notes of a given version', () => {
    const r = run('0.1.0');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^### Added\n/);
  });

  it('fails with a message when the changelog has no entry for the version', () => {
    const r = run('99.0.0');
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /CHANGELOG\.md has no entry for 99\.0\.0/);
  });
});
