import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { scanFiles } from './helpers/scan.ts';

const ROOT = join(import.meta.dirname, '..');
const SHIPPED_DIRS = ['extensions', 'lib'];
const isExecutableSource = (name: string) => /\.([mc]?ts|[mc]?js)$/.test(name) && !/\.d\.[mc]?ts$/.test(name);

// Node's coverage report lists only loaded modules, so loading every one keeps an untested module from escaping the
// coverage thresholds.
describe('shipped modules', () => {
  it('all load, so the coverage report counts each of them', async () => {
    const problems: string[] = [];
    const modules: string[] = [];
    for await (const item of scanFiles(ROOT, SHIPPED_DIRS, isExecutableSource)) {
      if (item.kind === 'problem') problems.push(item.problem);
      else if (item.kind === 'file') modules.push(item.path);
    }
    assert.deepEqual(problems, []);
    assert.ok(modules.length > 0, 'no shipped modules found');

    const failures: string[] = [];
    for (const path of modules.sort()) {
      try {
        await import(pathToFileURL(join(ROOT, path)).href);
      } catch (error) {
        failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    assert.deepEqual(failures, []);
  });
});
