import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { runChild } from './helpers/extensions.ts';
import { readFileBelow } from './helpers/scan.ts';

const root = join(import.meta.dirname, '..');
const PRELOAD = '--import=./test/helpers/isolate-child-coverage.ts';
const CHILD_DEADLINE_MS = 20_000;

const scriptsOf = async (manifest: string): Promise<Record<string, string>> => JSON.parse(await readFileBelow(root, manifest)).scripts;
const preloads = (script: string) => [...script.matchAll(/--import[= ](\S+)/g)].map((m) => `--import=${m[1]}`);

describe('test suite: child process coverage', () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'child-coverage-')));
  after(() => rmSync(temp, { recursive: true, force: true }));

  it('the test and test:coverage scripts preload isolate-child-coverage.ts', async () => {
    const scripts = await scriptsOf('package.json');
    assert.ok(preloads(scripts.test).includes(PRELOAD), 'test');
    assert.ok(preloads(scripts['test:coverage']).includes(PRELOAD), 'test:coverage');
  });

  it('a test process writes its own coverage, and its children inherit none and write none', async (t) => {
    const test = preloads((await scriptsOf('package.json')).test);
    const coverageDir = join(temp, 'coverage');
    // One child gets this environment, the other an explicit one without the variable, which spawn() would refill.
    const parentScript = [
      "const { spawnSync } = require('node:child_process');",
      "const probe = ['-e', 'process.stdout.write(process.env.NODE_V8_COVERAGE ?? \"unset\")'];",
      'const inherited = spawnSync(process.execPath, probe, { encoding: "utf8" });',
      'const explicit = spawnSync(process.execPath, probe, { encoding: "utf8", env: { PATH: process.env.PATH } });',
      'process.stdout.write(JSON.stringify({ pid: process.pid, children: [inherited.stdout, explicit.stdout] }));',
    ].join('\n');
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: coverageDir };
    // Inherited from this file's runner, it would make the child report to that runner instead of printing.
    delete env.NODE_TEST_CONTEXT;
    const out = await runChild([...test, '-e', parentScript], env, root, { deadlineMs: CHILD_DEADLINE_MS, signal: t.signal });
    const { pid, children } = JSON.parse(out) as { pid: number; children: string[] };
    assert.deepEqual(children, ['unset', 'unset']);
    const files = readdirSync(coverageDir);
    assert.equal(files.length, 1, `coverage files: ${files.join(', ')}`);
    assert.match(files[0], new RegExp(`^coverage-${pid}-`));
    const stat = lstatSync(join(coverageDir, files[0]));
    assert.ok(stat.isFile() && stat.size > 0, 'the test process wrote an empty coverage file');
  });
});
