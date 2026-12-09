import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { detectRepo, remoteRepos, type Exec } from '../extensions/pr-status/repo.ts';
import { prPage, type Pr } from '../extensions/pr-status/status.ts';

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'pr-status-dot-segment-')));
  dirs.push(d);
  return d;
};

const fetchLine = (url: string) => `origin\t${url} (fetch)\n`;

// A `.` or `..` path segment is resolved away by a browser, so a page named by one is not that repository's page.
// URL parsing already resolves such segments in a remote's owner; a repository name becomes one only once `.git` is
// removed.
const DOT_NAME_REMOTES = [
  'https://github.com/o/..git',
  'https://github.com/o/...git',
  'git@github.com:o/..git',
  'git@github.com:o/...git',
  'ssh://git@github.com/o/...git',
  'https://github.com/o/.%2egit',
  'https://github.com/o/%2E.git',
  'https://github.com/o/..%2Egit',
];

describe('remote URLs naming a dot-segment repository', () => {
  it('name no repository for a repository name of . or .. after .git is removed', () => {
    const named = DOT_NAME_REMOTES.filter((url) => remoteRepos(fetchLine(url)).length > 0);
    assert.deepEqual(named, []);
  });

  it('still name a repository whose name only starts with a dot', () => {
    assert.deepEqual(remoteRepos(fetchLine('https://github.com/o/.r.git')), [{ host: 'github.com', owner: 'o', name: '.r', ssh: false }]);
    assert.deepEqual(remoteRepos(fetchLine('https://github.com/o/r...git')), [{ host: 'github.com', owner: 'o', name: 'r..', ssh: false }]);
  });

  it('give detection no repository', async () => {
    const exec: Exec = async (command) =>
      command === 'git'
        ? { code: 0, stdout: fetchLine('https://github.com/o/...git'), stderr: '' }
        : { code: 0, stdout: 'hostname github.com\n', stderr: '' };
    assert.deepEqual(await detectRepo(tmp(), exec, { GH_CONFIG_DIR: tmp() }), []);
  });
});

describe('PR pages with a dot-segment owner or repository', () => {
  const pr = (url: string) => ({ number: 7, url }) as Pr;

  it('name no page for an owner or repository of . or ..', () => {
    const named = [
      'https://github.com/./r/pull/7',
      'https://github.com/../r/pull/7',
      'https://github.com/o/./pull/7',
      'https://github.com/o/../pull/7',
      'https://github.com/./../pull/7',
    ].filter((url) => prPage(pr(url)) !== undefined);
    assert.deepEqual(named, []);
  });

  it('still name the page of an owner or repository that only contains dots among other characters', () => {
    assert.deepEqual(prPage(pr('https://github.com/o.x/.r/pull/7')), { host: 'github.com', owner: 'o.x', name: '.r' });
    assert.deepEqual(prPage(pr('https://github.com/o/r../pull/7')), { host: 'github.com', owner: 'o', name: 'r..' });
  });
});
