import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MAX_CHANGELOG_BYTES, MAX_PACKAGE_JSON_BYTES } from '../scripts/release-files.ts';
import { type ReleaseSandbox, releaseSandbox } from './helpers/release-sandbox.ts';

const sandboxes: ReleaseSandbox[] = [];
after(() => {
  for (const sandbox of sandboxes) sandbox.cleanup();
});

const CHANGELOG = '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n';
const PACKAGE_JSON = '{"version":"1.0.0"}\n';
const REFUSED = {
  'CHANGELOG.md': 'CHANGELOG.md must be a regular file of at most 1048576 bytes.\n',
  'package.json': 'package.json must be a regular file of at most 65536 bytes.\n',
} as const;
type ReleaseFile = keyof typeof REFUSED;

/** `head`, padded with lines of `x` to exactly `bytes` bytes. */
function padded(head: string, bytes: number): string {
  const missing = bytes - Buffer.byteLength(head);
  assert.ok(missing >= 1);
  return `${head}${'x'.repeat(missing - 1)}\n`;
}

/** A package.json with version 1.0.0 of exactly `bytes` bytes. */
function packageJsonOf(bytes: number): string {
  const head = '{"version":"1.0.0","description":"';
  const tail = '"}\n';
  return `${head}${'a'.repeat(bytes - head.length - tail.length)}${tail}`;
}

const fileOf = (name: ReleaseFile, bytes: number) => (name === 'CHANGELOG.md' ? padded(CHANGELOG, bytes) : packageJsonOf(bytes));
const capOf = (name: ReleaseFile) => (name === 'CHANGELOG.md' ? MAX_CHANGELOG_BYTES : MAX_PACKAGE_JSON_BYTES);

/** A checkout with a released 1.0.0 committed, so each entry point has nothing to do when its inputs are valid. */
function checkout(): ReleaseSandbox {
  const sandbox = releaseSandbox('release-input-files-');
  sandboxes.push(sandbox);
  writeFileSync(join(sandbox.root, 'package.json'), PACKAGE_JSON);
  writeFileSync(join(sandbox.root, 'CHANGELOG.md'), CHANGELOG);
  sandbox.git('add', 'package.json', 'CHANGELOG.md');
  sandbox.commit('feat: initial release');
  return sandbox;
}

type Variant = (sandbox: ReleaseSandbox, name: ReleaseFile) => void;

const replace = (sandbox: ReleaseSandbox, name: ReleaseFile) => {
  const path = join(sandbox.root, name);
  rmSync(path, { force: true });
  return path;
};

const VARIANTS: [label: string, apply: Variant][] = [
  [
    'a symbolic link to a valid file',
    (sandbox, name) => {
      const real = join(sandbox.root, '.real');
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, name), name === 'CHANGELOG.md' ? CHANGELOG : PACKAGE_JSON);
      symlinkSync(join(real, name), replace(sandbox, name));
    },
  ],
  [
    'a relative symbolic link to a valid file',
    (sandbox, name) => {
      writeFileSync(join(sandbox.root, `${name}.real`), name === 'CHANGELOG.md' ? CHANGELOG : PACKAGE_JSON);
      symlinkSync(`${name}.real`, replace(sandbox, name));
    },
  ],
  ['a FIFO', (sandbox, name) => execFileSync('mkfifo', [replace(sandbox, name)])],
  ['a directory', (sandbox, name) => mkdirSync(replace(sandbox, name))],
  ['one byte over its cap', (sandbox, name) => writeFileSync(replace(sandbox, name), fileOf(name, capOf(name) + 1))],
];

const ENTRY_POINTS: [script: string, args: (name: ReleaseFile) => string[]][] = [
  ['release-gate.ts', () => ['HEAD']],
  // Without a version argument the script reads package.json for it.
  ['release-notes.ts', (name) => (name === 'CHANGELOG.md' ? ['1.0.0'] : [])],
  ['release-backfill.ts', () => ['--dry-run']],
];

describe('release input files', () => {
  it('caps CHANGELOG.md at 1 MiB and package.json at 64 KiB', () => {
    assert.equal(MAX_CHANGELOG_BYTES, 1024 * 1024);
    assert.equal(MAX_PACKAGE_JSON_BYTES, 64 * 1024);
  });

  for (const [script, args] of ENTRY_POINTS) {
    for (const name of ['CHANGELOG.md', 'package.json'] as const) {
      for (const [label, apply] of VARIANTS) {
        it(`${script} refuses ${name} as ${label}`, () => {
          const sandbox = checkout();
          apply(sandbox, name);
          const result = sandbox.run(script, args(name));
          assert.equal(result.signal, null, `${script} did not finish: it blocked on the ${label}`);
          assert.equal(result.status, 1);
          assert.equal(result.stderr, REFUSED[name]);
          assert.deepEqual(
            sandbox.ghCalls().filter((call) => call.startsWith('release create')),
            [],
          );
        });
      }

      it(`${script} reads ${name} of exactly its cap`, () => {
        const sandbox = checkout();
        writeFileSync(join(sandbox.root, name), fileOf(name, capOf(name)));
        const result = sandbox.run(script, args(name));
        assert.equal(result.stderr, '');
        assert.equal(result.status, 0);
      });
    }
  }

  for (const [label, content] of [
    ['malformed JSON', '{"version": '],
    ['a numeric version', '{"version":1}'],
    ['a version with a line break', '{"version":"1.0.0\\nx=1"}'],
  ] as const) {
    it(`release-notes.ts refuses a package.json with ${label}`, () => {
      const sandbox = checkout();
      writeFileSync(join(sandbox.root, 'package.json'), content);
      const result = sandbox.run('release-notes.ts');
      assert.equal(result.status, 1);
      assert.equal(result.stderr, 'package.json version must have the form x.y.z.\n');
      assert.equal(result.stdout, '');
    });
  }

  it('reads both files through the one shared bounded reader in every release script', () => {
    const source = (name: string) => readFileSync(join(import.meta.dirname, '..', 'scripts', name), 'utf8');
    assert.match(source('release-files.ts'), /from '\.\.\/lib\/bounded-read\.ts'/);
    for (const script of ['release-gate.ts', 'release-notes.ts', 'release-backfill.ts']) {
      assert.match(source(script), /from '\.\/release-files\.ts'/, script);
      assert.doesNotMatch(source(script), /\breadFileSync\b|\breadFile\b/, script);
    }
  });
});
