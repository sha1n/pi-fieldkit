import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { repoLabel } from '../extensions/footer/repo.ts';

const HOME = '/Users/me';

describe('repoLabel', () => {
  it('shows the repository name at the root of the main checkout', () => {
    assert.equal(repoLabel('/Users/me/code/alpine', HOME, '/Users/me/code/alpine', '/Users/me/code/alpine/.git'), 'alpine');
  });

  it('appends the path below the repository root', () => {
    assert.equal(repoLabel('/Users/me/code/alpine/src/api', HOME, '/Users/me/code/alpine', '/Users/me/code/alpine/.git'), 'alpine/src/api');
  });

  it('shows the repository and worktree names in a linked worktree', () => {
    assert.equal(
      repoLabel(
        '/Users/me/orca/workspaces/alpine/eng-4781-pr-5788',
        HOME,
        '/Users/me/orca/workspaces/alpine/eng-4781-pr-5788',
        '/Users/me/code/w/alpine/.git',
      ),
      'alpine/eng-4781-pr-5788',
    );
  });

  it('names a bare repository without its .git suffix', () => {
    assert.equal(repoLabel('/srv/wt/feature', HOME, '/srv/wt/feature', '/srv/alpine.git'), 'alpine/feature');
  });

  it('falls back to the root label when the working directory is not below the root', () => {
    assert.equal(repoLabel('/tmp/alpine', HOME, '/private/tmp/alpine', '/private/tmp/alpine/.git'), 'alpine');
  });

  it('shows a home-relative path outside a repository', () => {
    assert.equal(repoLabel('/Users/me/notes', HOME), '~/notes');
    assert.equal(repoLabel(HOME, HOME), '~');
  });

  it('shows an absolute path outside a repository and outside home', () => {
    assert.equal(repoLabel('/etc', HOME), '/etc');
  });

  it('strips terminal control characters from a path outside a repository', () => {
    assert.equal(repoLabel('/Users/me/x\x1b]0;pwn\x07y\x9b2J', HOME), '~/x]0;pwny2J');
    assert.equal(repoLabel('/tmp/\x1b[31mred', HOME), '/tmp/[31mred');
  });

  it('strips terminal control characters from the worktree and subdirectory names', () => {
    assert.equal(repoLabel('/srv/wt/fe\x1bature/s\x9drc', HOME, '/srv/wt/fe\x1bature', '/srv/alpine.git'), 'alpine/feature/src');
  });

  it('strips terminal control characters from the repository name', () => {
    assert.equal(repoLabel('/srv/al\x85pine', HOME, '/srv/al\x85pine', '/srv/al\x85pine/.git'), 'alpine');
  });
});
