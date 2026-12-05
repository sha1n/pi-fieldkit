import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseLabels, readInput } from '../scripts/release-gate.ts';

const script = fileURLToPath(new URL('../scripts/release-gate.ts', import.meta.url));

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

describe('parseLabels', () => {
  it('reads a JSON array of label names', () => {
    assert.deepEqual(parseLabels('["dependencies","no-release"]'), ['dependencies', 'no-release']);
    assert.deepEqual(parseLabels('[]'), []);
  });

  it('reads an unset value as no labels', () => {
    assert.deepEqual(parseLabels(undefined), []);
  });

  it('rejects text that is not JSON', () => {
    assert.throws(() => parseLabels('no-release'), /PR_LABELS/);
    assert.throws(() => parseLabels(''), /PR_LABELS/);
  });

  it('rejects JSON that is not an array of strings', () => {
    assert.throws(() => parseLabels('"no-release"'), /PR_LABELS/);
    assert.throws(() => parseLabels('{"name":"no-release"}'), /PR_LABELS/);
    assert.throws(() => parseLabels('[{"name":"no-release"}]'), /PR_LABELS/);
  });
});

describe('release-gate CLI', () => {
  it('passes when the base is the checked-out commit', () => {
    // The label keeps an uncommitted change to a shipped package.json field from failing the test.
    const result = run(['HEAD'], { PR_LABELS: '["no-release"]' });
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0);
  });

  it('fails without a base ref', () => {
    const result = run([]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /<base-ref>/);
  });

  it('fails on a base ref that git would read as an option', () => {
    const result = run(['--output=/dev/null']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /<base-ref>/);
  });

  it('fails on labels that are not valid JSON', () => {
    const result = run(['HEAD'], { PR_LABELS: 'no-release' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /PR_LABELS/);
  });

  it('fails on a base ref that does not exist, without a stack trace', () => {
    const result = run(['no-such-ref']);
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  });
});

describe('readInput', () => {
  let dir: string;
  let emptyRoot: string;
  let withPackage: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (message: string) => {
    git('commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const root = () => pathToFileURL(`${dir}/`);

  before(() => {
    // readInput runs git with this process's environment; a GIT_DIR set by a caller such as `git rebase -x`
    // would point it at another repository.
    for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'release-gate-')));
    git('init', '-q', '-b', 'main');
    emptyRoot = commit('chore: initialize repository');
    writeFileSync(join(dir, 'package.json'), '{"version":"1.0.0"}\n');
    writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [1.0.0] - 2026-01-01\n');
    git('add', 'package.json', 'CHANGELOG.md');
    withPackage = commit('feat: initial release');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('reads no base package.json from a base commit without one', () => {
    const input = readInput(emptyRoot, root());
    assert.equal(input.basePackageJson, undefined);
    assert.deepEqual(input.changedFiles.sort(), ['CHANGELOG.md', 'package.json']);
    assert.equal(input.headPackageJson, '{"version":"1.0.0"}\n');
  });

  it("reads the base commit's package.json", () => {
    assert.equal(readInput(withPackage, root()).basePackageJson, '{"version":"1.0.0"}\n');
  });

  it('fails on a base ref that does not exist', () => {
    assert.throws(() => readInput('no-such-ref', root()));
  });

  it('rejects a base ref that git would read as an option, without running git', () => {
    withFakeGit('touch "$0.ran"', (ran) => {
      assert.throws(() => readInput('--output=/dev/null', root()), /must not start with "-"/);
      assert.equal(ran(), false);
    });
  });

  it('stops git at its deadline', () => {
    withFakeGit('exec sleep 10', () => {
      const started = Date.now();
      assert.throws(() => readInput('HEAD', root(), { timeoutMs: 100, maxBytes: 1024 }), { code: 'ETIMEDOUT' });
      assert.ok(Date.now() - started < 5000);
    });
  });

  it('stops git once its output passes the byte cap', () => {
    withFakeGit('head -c 4096 /dev/zero', () => {
      assert.throws(() => readInput('HEAD', root(), { timeoutMs: 5000, maxBytes: 1024 }), { code: 'ENOBUFS' });
    });
  });

  /** Runs `body` with a `git` on PATH that runs `script`; `ran` tells whether it was started. */
  function withFakeGit(script: string, body: (ran: () => boolean) => void): void {
    const bin = join(dir, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, 'git');
    writeFileSync(fake, `#!/bin/sh\n${script}\n`);
    chmodSync(fake, 0o755);
    rmSync(`${fake}.ran`, { force: true });
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
    try {
      body(() => existsSync(`${fake}.ran`));
    } finally {
      process.env.PATH = path;
    }
  }
});
