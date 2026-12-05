import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { readFileBelow, replaceFileBelow, scanFiles } from './helpers/scan.ts';
import { shippedSources } from './helpers/sources.ts';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'repository-file-links-')));
let root: string;
let outside: string;
let n = 0;

after(() => {
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  n++;
  root = join(base, `root-${n}`);
  outside = join(base, `outside-${n}`);
  mkdirSync(join(root, 'test', 'fixtures'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'snapshot.json'), 'outside\n');
});

/** Replaces `test/fixtures` below the root with a link to the outside directory. */
function linkFixtures(): void {
  rmSync(join(root, 'test', 'fixtures'), { recursive: true });
  symlinkSync(outside, join(root, 'test', 'fixtures'));
}

describe('reading a repository file', () => {
  it('reads a regular file below real directories', async () => {
    writeFileSync(join(root, 'test', 'fixtures', 'snapshot.json'), 'inside\n');
    assert.equal(await readFileBelow(root, 'test/fixtures/snapshot.json'), 'inside\n');
  });

  it('refuses a file reached through a linked directory', async () => {
    linkFixtures();
    await assert.rejects(readFileBelow(root, 'test/fixtures/snapshot.json'), /test\/fixtures is not a real directory/);
  });

  it('refuses a link at the file', async () => {
    symlinkSync(join(outside, 'snapshot.json'), join(root, 'test', 'fixtures', 'snapshot.json'));
    await assert.rejects(readFileBelow(root, 'test/fixtures/snapshot.json'));
  });

  it('refuses a file longer than the cap', async () => {
    writeFileSync(join(root, 'test', 'fixtures', 'snapshot.json'), 'x'.repeat(11));
    await assert.rejects(readFileBelow(root, 'test/fixtures/snapshot.json', 10), /larger than 10 bytes/);
  });

  it('refuses a path that leaves the root', async () => {
    await assert.rejects(readFileBelow(root, `../outside-${n}/snapshot.json`), /not below/);
  });
});

describe('replacing a repository file', () => {
  it('writes the text and leaves no temp file', () => {
    writeFileSync(join(root, 'test', 'fixtures', 'snapshot.json'), 'old\n');
    replaceFileBelow(root, 'test/fixtures/snapshot.json', 'new\n');
    assert.equal(readFileSync(join(root, 'test', 'fixtures', 'snapshot.json'), 'utf8'), 'new\n');
    assert.deepEqual(readdirSync(join(root, 'test', 'fixtures')), ['snapshot.json']);
  });

  it('creates a missing file', () => {
    replaceFileBelow(root, 'test/fixtures/snapshot.json', 'new\n');
    assert.equal(readFileSync(join(root, 'test', 'fixtures', 'snapshot.json'), 'utf8'), 'new\n');
  });

  it('writes nothing through a linked directory', () => {
    linkFixtures();
    assert.throws(() => replaceFileBelow(root, 'test/fixtures/snapshot.json', 'new\n'), /test\/fixtures is not a real directory/);
    assert.equal(readFileSync(join(outside, 'snapshot.json'), 'utf8'), 'outside\n');
    assert.deepEqual(readdirSync(outside), ['snapshot.json']);
  });

  it('writes nothing through a link at the file', () => {
    const link = join(root, 'test', 'fixtures', 'snapshot.json');
    symlinkSync(join(outside, 'snapshot.json'), link);
    assert.throws(() => replaceFileBelow(root, 'test/fixtures/snapshot.json', 'new\n'), /not a regular file/);
    assert.equal(readFileSync(join(outside, 'snapshot.json'), 'utf8'), 'outside\n');
    assert.ok(lstatSync(link).isSymbolicLink());
  });
});

describe('scanning a directory', () => {
  it('reports a scan directory below a linked directory', async () => {
    mkdirSync(join(outside, 'docs'));
    rmSync(join(root, 'test'), { recursive: true });
    symlinkSync(outside, join(root, 'test'));
    const items = [];
    for await (const item of scanFiles(root, ['test/docs'], () => true)) items.push(item);
    assert.deepEqual(items, [{ kind: 'problem', path: 'test/docs', problem: 'test: not a real directory' }]);
  });
});

describe('the shipped sources', () => {
  beforeEach(() => {
    mkdirSync(join(root, 'extensions', 'tool'), { recursive: true });
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'extensions', 'tool', 'index.ts'), 'export {};\n');
    writeFileSync(join(root, 'lib', 'format.ts'), 'export {};\n');
  });

  it('are the TypeScript files of extensions/ and lib/', async () => {
    assert.deepEqual(Object.keys(await shippedSources(root)).sort(), ['extensions/tool/index.ts', 'lib/format.ts']);
  });

  it('fail on a linked scan root', async () => {
    rmSync(join(root, 'lib'), { recursive: true });
    symlinkSync(outside, join(root, 'lib'));
    await assert.rejects(shippedSources(root), /lib: not a real directory/);
  });

  it('fail on a linked directory inside a scan root', async () => {
    symlinkSync(outside, join(root, 'extensions', 'linked'));
    await assert.rejects(shippedSources(root), /extensions\/linked: not a regular file/);
  });

  it('fail on a source longer than the cap', async () => {
    writeFileSync(join(root, 'lib', 'large.ts'), 'x'.repeat(1024 * 1024 + 1));
    await assert.rejects(shippedSources(root), /lib\/large.ts: larger than/);
  });
});
