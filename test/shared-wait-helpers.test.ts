import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import { describe, it } from 'node:test';
import { scanFiles } from './helpers/scan.ts';

const TEST_ROOT = import.meta.dirname;
const HELPERS_DIR = `helpers${sep}`;
const LOCAL_DEFINITION = /^\s*(?:export\s+)?(?:(?:async\s+)?function\s+(waitFor|sleep)\b|const\s+(waitFor|sleep)\s*=)/;

const ALLOWED: Record<string, string> = {
  [join('subagents', 'fixtures', 'fake-child.ts')]:
    'polls with setImmediate against performance.now so it progresses under mock.timers, which the shared setTimeout/Date.now helper cannot',
};

describe('test wait helpers', () => {
  it('waitFor and sleep are defined only in test/helpers', async () => {
    const problems: string[] = [];
    const offenders: string[] = [];
    for await (const item of scanFiles(TEST_ROOT, ['.'], (name) => /\.(?:ts|mjs)$/.test(name))) {
      if (item.kind === 'problem') problems.push(item.problem);
      if (item.kind !== 'file' || item.path.startsWith(HELPERS_DIR) || item.path in ALLOWED) continue;
      item.text.split('\n').forEach((line, index) => {
        const match = LOCAL_DEFINITION.exec(line);
        if (match) offenders.push(`${item.path}:${index + 1}: ${match[1] ?? match[2]}`);
      });
    }
    assert.deepEqual(problems, []);
    assert.deepEqual(offenders.sort(), []);
  });
});
