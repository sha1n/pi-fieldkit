import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { after, describe, it } from 'node:test';
import * as repo from '../extensions/pr-status/repo.ts';

const { remoteRepos } = repo;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'pr-status-remote-bounds-')));
  dirs.push(d);
  return d;
};

// The decoded URL path, leading slash included, of the longest remote that can name a repository.
const MAX_REMOTE_PATH_LENGTH = 1024;
// `git remote -v` output is capped at 256 KiB; each crafted URL appears twice (fetch and push) within it.
const MAX_GIT_OUTPUT = 256 * 1024;

const fetchLine = (url: string) => `origin\t${url} (fetch)\n`;
const remote = (host: string, owner: string, name: string, ssh: boolean) => ({ host, owner, name, ssh });

describe('remote URL path length cap', () => {
  it('exports the cap on the decoded path of a remote URL', () => {
    assert.equal((repo as Record<string, unknown>).MAX_REMOTE_PATH_LENGTH, MAX_REMOTE_PATH_LENGTH);
  });

  it('names the repository of a remote whose decoded path is exactly at the cap', () => {
    const name = 'r'.repeat(MAX_REMOTE_PATH_LENGTH - '/o/'.length);
    assert.deepEqual(remoteRepos(fetchLine(`https://github.com/o/${name}`)), [remote('github.com', 'o', name, false)]);
    assert.deepEqual(remoteRepos(fetchLine(`git@github.com:o/${name}`)), [remote('github.com', 'o', name, true)]);
  });

  it('names no repository for a remote whose decoded path is one past the cap', () => {
    const name = 'r'.repeat(MAX_REMOTE_PATH_LENGTH - '/o/'.length + 1);
    assert.deepEqual(remoteRepos(fetchLine(`https://github.com/o/${name}`)), []);
    assert.deepEqual(remoteRepos(fetchLine(`git@github.com:o/${name}`)), []);
  });

  it('names no repository for an owner and name padded past the cap with slashes', () => {
    const pad = '/'.repeat(MAX_REMOTE_PATH_LENGTH);
    for (const url of [`https://github.com/${pad}o/r`, `https://github.com/o/r${pad}`, `git@github.com:${pad}o/r.git`]) {
      assert.deepEqual(remoteRepos(fetchLine(url)), [], url.slice(0, 40));
    }
  });

  it('measures the decoded path, so percent-encoded slashes count once each', () => {
    // 400 encoded slashes decode to a 405-character path: within the cap though the encoded path is not.
    assert.deepEqual(remoteRepos(fetchLine(`https://github.com/o/r${'%2F'.repeat(400)}`)), [remote('github.com', 'o', 'r', false)]);
    assert.deepEqual(remoteRepos(fetchLine(`https://github.com/o/r${'%2F'.repeat(MAX_REMOTE_PATH_LENGTH)}`)), []);
  });

  it('still trims leading and trailing slashes within the cap, as gh does', () => {
    assert.deepEqual(remoteRepos(fetchLine('https://github.com///o/r.git//')), [remote('github.com', 'o', 'r', false)]);
  });
});

describe('crafted remote URLs and .git files parse within a deadline', () => {
  const DEADLINE_MS = 10_000;
  const PARSE_BOUND_MS = 500;

  it('parses runs of slashes that fill the git output cap, and a .git file of interior spaces at its cap', async () => {
    const slashes = Math.floor(MAX_GIT_OUTPUT / 2) - 100;
    const encodedSlashes = Math.floor(slashes / 3);
    const gitFileDir = tmp();
    const target = `x${' '.repeat(repo.MAX_GIT_FILE_BYTES - 'gitdir: x'.length - 2)}y`;
    const gitFile = `gitdir: ${target}`;
    assert.ok(gitFile.length <= repo.MAX_GIT_FILE_BYTES);
    writeFileSync(join(gitFileDir, '.git'), gitFile);

    const worker = new Worker(new URL('./fixtures/pr-status-remote-parse-worker.ts', import.meta.url), {
      workerData: { slashes, encodedSlashes, gitFileDir },
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const results = await Promise.race([
        new Promise<{ name: string; length: number; repos: unknown; ms: number }[]>((resolvePromise, reject) => {
          worker.once('message', resolvePromise);
          worker.once('error', reject);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`parsing did not finish within ${DEADLINE_MS} ms`)), DEADLINE_MS);
        }),
      ]);
      for (const result of results.slice(0, -1)) {
        assert.ok(result.length <= MAX_GIT_OUTPUT, `${result.name}: ${result.length} characters exceed the git output cap`);
        assert.deepEqual(result.repos, [], result.name);
        assert.ok(result.ms < PARSE_BOUND_MS, `${result.name}: parsed in ${Math.round(result.ms)} ms`);
      }
      const gitDir = results.at(-1)!;
      // git takes the gitdir line's path as written after `gitdir: `, interior spaces included.
      assert.equal(gitDir.repos, resolve(gitFileDir, target));
      assert.ok(gitDir.ms < PARSE_BOUND_MS, `${gitDir.name}: parsed in ${Math.round(gitDir.ms)} ms`);
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  });
});
