import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { runChild } from './helpers/extensions.ts';
import { readFileBelow } from './helpers/scan.ts';

const root = join(import.meta.dirname, '..');
const GIT_DEADLINE_MS = 10_000;
const CHILD_DEADLINE_MS = 20_000;
const MAX_SENTINEL_ENTRIES = 10_000;
const MAX_SENTINEL_FILE_BYTES = 1024 * 1024;

const scriptsOf = async (manifest: string): Promise<Record<string, string>> => JSON.parse(await readFileBelow(root, manifest)).scripts;
const preloads = (script: string) => [...script.matchAll(/--import[= ](\S+)/g)].map((m) => `--import=${m[1]}`);

/** `process.env` with the repository-locating and arbitrary GIT_* variables a caller such as `git rebase -x` may set. */
function inheritedEnv(gitDir: string, workTree: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: workTree,
    GIT_INDEX_FILE: join(gitDir, 'index'),
    GIT_COMMON_DIR: gitDir,
    GIT_CONFIG_PARAMETERS: "'core.bare'='true'",
    GIT_FOO_BAR: 'x',
  };
  // Inherited from this file's runner, it would make the child report to that runner instead of printing.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** The bytes of the regular file `path`, opened without following a link; throws when it is longer than `maxBytes`. */
function readBytes(path: string, maxBytes: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path}: not a regular file`);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > maxBytes) throw new Error(`${path}: larger than ${maxBytes} bytes`);
    }
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

/** Every path below `dir` with a hash of its file bytes or its link target; reads open no link and are capped. */
function snapshot(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  let count = 0;
  const walk = (rel: string) => {
    const handle = opendirSync(join(dir, rel));
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++count > MAX_SENTINEL_ENTRIES) throw new Error(`${dir}: over ${MAX_SENTINEL_ENTRIES} entries`);
        const path = join(rel, entry.name);
        const stat = lstatSync(join(dir, path));
        if (stat.isDirectory()) {
          entries[path] = '<dir>';
          walk(path);
        } else if (stat.isSymbolicLink()) {
          entries[path] = `<link> ${readlinkSync(join(dir, path))}`;
        } else {
          entries[path] = createHash('sha256')
            .update(readBytes(join(dir, path), MAX_SENTINEL_FILE_BYTES))
            .digest('hex');
        }
      }
    } finally {
      handle.closeSync();
    }
  };
  walk('');
  return entries;
}

describe('test suite: an inherited git environment', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'git-env-sentinel-')));
  after(() => rmSync(temp, { recursive: true, force: true }));

  it('every test script preloads the same files', async () => {
    const test = preloads((await scriptsOf('package.json')).test);
    assert.ok(test.length > 0, 'the test script preloads nothing');
    for (const manifest of ['package.json', 'ci/pi-floor/package.json']) {
      const scripts = await scriptsOf(manifest);
      assert.deepEqual(preloads(scripts.test), test, `${manifest} test`);
      assert.deepEqual(preloads(scripts['test:coverage']), test, `${manifest} test:coverage`);
    }
  });

  it('reaches no test process: every GIT_* variable is gone before a test runs', async (t) => {
    const test = preloads((await scriptsOf('package.json')).test);
    const printGitKeys = "process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('GIT_'))))";
    const env = inheritedEnv(join(temp, 'absent', '.git'), join(temp, 'absent'));
    const out = await runChild([...test, '-e', printGitKeys], env, root, { deadlineMs: CHILD_DEADLINE_MS, signal: t.signal });
    assert.deepEqual(JSON.parse(out), []);
  });

  it('leaves the repository GIT_DIR points at unchanged while a test that runs git passes', async (t) => {
    const test = preloads((await scriptsOf('package.json')).test);
    const sentinel = join(temp, 'sentinel');
    const gitEnv = { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', args, { env: gitEnv, stdio: 'pipe', timeout: GIT_DEADLINE_MS, killSignal: 'SIGKILL' });
    git('init', '-q', '-b', 'main', sentinel);
    git('-C', sentinel, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 's');
    const before = snapshot(sentinel);

    // Run directly, not under `node --test`, so the only process to kill at the deadline is this child.
    const args = [...test, join(root, 'test', 'pr-status-index.test.ts')];
    const env = inheritedEnv(join(sentinel, '.git'), sentinel);
    const run = await runChild(args, env, root, { deadlineMs: CHILD_DEADLINE_MS, signal: t.signal }).then(
      () => undefined,
      (error: Error) => error,
    );

    assert.deepEqual(snapshot(sentinel), before, 'the test changed the repository GIT_DIR points at');
    assert.equal(run, undefined, `test/pr-status-index.test.ts failed: ${run?.message}`);
  });
});
