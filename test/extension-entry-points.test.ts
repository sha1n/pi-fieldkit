import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { extensionEntryPoints } from './helpers/extensions.ts';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'extension-entry-points-')));
let dir: string;
let n = 0;

after(() => {
  rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
  n++;
  dir = join(base, `extensions-${n}`);
  mkdirSync(dir);
});

function file(path: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), 'export default () => {};\n');
}

describe('the extension entry points the startup harness loads', () => {
  it('are the .ts files and the index.ts of each directory, as pi discovers them', () => {
    for (const path of [
      'single.ts',
      'notes.md',
      'ts-dir/index.ts',
      'ts-dir/helper.ts',
      'no-index/helper.ts',
      '.hidden.ts',
      '.hidden-dir/index.ts',
      'node_modules/index.ts',
    ]) {
      file(path);
    }
    assert.deepEqual(extensionEntryPoints(dir), ['single.ts', 'ts-dir/index.ts']);
  });

  it('refuse a linked entry file', () => {
    file('../target.ts');
    symlinkSync(join(dir, '..', 'target.ts'), join(dir, 'linked.ts'));
    assert.throws(() => extensionEntryPoints(dir), /linked\.ts: a link/);
  });

  it('refuse a linked extension directory', () => {
    file('../target-dir/index.ts');
    symlinkSync(join(dir, '..', 'target-dir'), join(dir, 'linked'));
    assert.throws(() => extensionEntryPoints(dir), /linked: a link/);
  });

  it('refuse a linked index', () => {
    file('../target-index.ts');
    mkdirSync(join(dir, 'tool'));
    symlinkSync(join(dir, '..', 'target-index.ts'), join(dir, 'tool', 'index.ts'));
    assert.throws(() => extensionEntryPoints(dir), /tool\/index\.ts: not a regular file/);
  });

  it('refuse a linked extensions directory', () => {
    const link = join(base, `linked-extensions-${n}`);
    symlinkSync(dir, link);
    assert.throws(() => extensionEntryPoints(link), /not a real directory/);
  });

  for (const name of ['index.ts', 'index.js', 'package.json', '.gitignore', '.ignore', '.fdignore']) {
    it(`refuse ${name} in the extensions directory, which changes what pi loads`, () => {
      file(name);
      assert.throws(() => extensionEntryPoints(dir), /does not load extensions as pi does/);
    });
  }

  it('refuse an extension directory with a package manifest', () => {
    file('tool/index.ts');
    file('tool/package.json');
    assert.throws(() => extensionEntryPoints(dir), /tool\/package\.json: this harness does not read extension manifests/);
  });
});
