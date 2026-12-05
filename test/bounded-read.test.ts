import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { readExamined } from '../lib/bounded-read.ts';

const root = mkdtempSync(join(tmpdir(), 'subagents-bounded-read-'));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

const CONTENT = '---\nname: reviewer\ndescription: Reviews.\n---\nBody\n';

/** A regular file and a symlink to it; the link has the identity of its target once followed. */
function linked(name: string): { target: string; link: string } | undefined {
  const target = join(root, `${name}-target.md`);
  const link = join(root, `${name}-link.md`);
  writeFileSync(target, CONTENT);
  try {
    symlinkSync(target, link);
  } catch {
    return undefined;
  }
  return { target, link };
}

const NO_NOFOLLOW = constants.O_NOFOLLOW === undefined ? 'this platform has no O_NOFOLLOW' : false;

describe('opening an examined file', () => {
  it('reads a regular file with the examined identity', async () => {
    const file = join(root, 'plain.md');
    writeFileSync(file, CONTENT);
    assert.equal(await readExamined(file, statSync(file, { bigint: true }), 1024, false), CONTENT);
  });

  it('returns nothing for a file longer than the cap', async () => {
    const file = join(root, 'long.md');
    writeFileSync(file, CONTENT);
    assert.equal(await readExamined(file, statSync(file, { bigint: true }), CONTENT.length - 1, false), undefined);
  });

  it('refuses a file other than the one examined', async () => {
    const file = join(root, 'swapped.md');
    const other = join(root, 'other.md');
    writeFileSync(file, CONTENT);
    writeFileSync(other, CONTENT);
    await assert.rejects(readExamined(file, statSync(other, { bigint: true }), 1024, false), /changed while it was being read/);
  });

  it('does not open a symlink that took the place of the examined file, when links are not followed', { skip: NO_NOFOLLOW }, async (t) => {
    const files = linked('refused');
    if (!files) return t.skip('this platform cannot create symlinks here');
    // The target's identity passes the identity check, so only the open flag can refuse the link.
    await assert.rejects(readExamined(files.link, statSync(files.target, { bigint: true }), 1024, false), { code: 'ELOOP' });
  });

  it('opens a symlink to the examined file when links are followed', async (t) => {
    const files = linked('followed');
    if (!files) return t.skip('this platform cannot create symlinks here');
    assert.equal(await readExamined(files.link, statSync(files.target, { bigint: true }), 1024, true), CONTENT);
  });
});
