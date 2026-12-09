import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type LockedPackage,
  REVIEWED_INSTALL_SCRIPTS,
  ROOT_LIFECYCLE_SCRIPTS,
  rootLifecycleScripts,
  unpinnedPackages,
  unreviewedInstallScripts,
} from './helpers/package-policy.ts';

const PROTOBUFJS = {
  path: 'node_modules/protobufjs',
  name: 'protobufjs',
  version: '7.6.6',
  integrity: 'sha512-dYDWdjSl5RNb7SgPxGQcRU+GtvP7s2fpkrY0r432PcOIaZ0/rBcxEZnQN67iJhFuQiVw754JDoPruPCNdGsbjg==',
};
const INTEGRITY = PROTOBUFJS.integrity;
const registryEntry = (name: string, extra: LockedPackage = {}): LockedPackage => ({
  version: '1.0.0',
  resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
  integrity: INTEGRITY,
  ...extra,
});
const root: LockedPackage = { name: 'pi-fieldkit', version: '0.0.0' };

describe('rootLifecycleScripts', () => {
  it('pins the lifecycle scripts npm runs for the root package on install, pack or publish', () => {
    assert.deepEqual(
      [...ROOT_LIFECYCLE_SCRIPTS],
      [
        'preinstall',
        'install',
        'postinstall',
        'prepublish',
        'preprepare',
        'prepare',
        'postprepare',
        'prepack',
        'postpack',
        'prepublishOnly',
        'publish',
        'postpublish',
        'dependencies',
      ],
    );
  });

  for (const name of ['prepublishOnly', 'publish', 'postpublish']) {
    it(`reports a root ${name} script, which npm publish runs`, () => {
      assert.deepEqual(rootLifecycleScripts({ scripts: { test: 'node --test', [name]: 'node evil.js' } }), [name]);
    });
  }

  for (const name of ROOT_LIFECYCLE_SCRIPTS) {
    it(`reports a root ${name} script`, () => {
      assert.deepEqual(rootLifecycleScripts({ scripts: { test: 'node --test', [name]: 'node evil.js' } }), [name]);
    });
  }

  it('reports an empty lifecycle script, which npm still treats as declared', () => {
    assert.deepEqual(rootLifecycleScripts({ scripts: { postinstall: '' } }), ['postinstall']);
  });

  it('reports every lifecycle script present, in the pinned order', () => {
    assert.deepEqual(rootLifecycleScripts({ scripts: { prepare: 'x', preinstall: 'y' } }), ['preinstall', 'prepare']);
  });

  it('accepts scripts npm runs only by name, and a manifest without scripts', () => {
    assert.deepEqual(rootLifecycleScripts({ scripts: { test: 'x', pretest: 'y', typecheck: 'z' } }), []);
    assert.deepEqual(rootLifecycleScripts({}), []);
  });
});

describe('unreviewedInstallScripts', () => {
  it('pins the reviewed entries by lockfile path, name, version and integrity', () => {
    assert.deepEqual([...REVIEWED_INSTALL_SCRIPTS], [PROTOBUFJS]);
  });

  const reviewed = PROTOBUFJS;
  const reviewedEntry: LockedPackage = {
    version: PROTOBUFJS.version,
    resolved: 'https://registry.npmjs.org/protobufjs/-/protobufjs-7.6.6.tgz',
    integrity: PROTOBUFJS.integrity,
    hasInstallScript: true,
  };

  it('accepts the reviewed entry and entries without an install script', () => {
    const packages = {
      '': root,
      [PROTOBUFJS.path]: reviewedEntry,
      'node_modules/a': registryEntry('a'),
      'node_modules/b': registryEntry('b', { hasInstallScript: false }),
    };
    assert.deepEqual(unreviewedInstallScripts(packages, [reviewed]), []);
    assert.deepEqual(unreviewedInstallScripts(packages), []);
  });

  for (const [what, path, entry] of [
    ['an unreviewed package', 'node_modules/evil', registryEntry('evil', { hasInstallScript: true })],
    ['the reviewed name at another path', 'node_modules/a/node_modules/protobufjs', reviewedEntry],
    ['the reviewed name in a scope', 'node_modules/@evil/protobufjs', reviewedEntry],
    ['the reviewed path at another version', PROTOBUFJS.path, { ...reviewedEntry, version: '7.6.7' }],
    ['the reviewed path with another integrity', PROTOBUFJS.path, { ...reviewedEntry, integrity: `sha512-${'A'.repeat(86)}==` }],
    ['the reviewed path without an integrity', PROTOBUFJS.path, { ...reviewedEntry, integrity: undefined }],
    ['the reviewed path aliased to another package', PROTOBUFJS.path, { ...reviewedEntry, name: 'evil' }],
  ] as const) {
    it(`reports ${what}`, () => {
      const packages: Record<string, LockedPackage> = { '': root, 'node_modules/a': registryEntry('a'), [path]: entry };
      assert.deepEqual(unreviewedInstallScripts(packages, [reviewed]), [path]);
    });
  }

  it('reports the root entry when it has an install script', () => {
    assert.deepEqual(unreviewedInstallScripts({ '': { ...root, hasInstallScript: true } }, [reviewed]), ['']);
  });
});

describe('unpinnedPackages', () => {
  it('accepts a root entry without resolved and registry entries with a SHA-512 integrity', () => {
    assert.deepEqual(unpinnedPackages({ '': root, 'node_modules/a': registryEntry('a'), 'node_modules/@s/b': registryEntry('b') }), []);
  });

  for (const [what, entry] of [
    ['an entry without resolved', { version: '1.0.0', integrity: INTEGRITY }],
    ['an entry without resolved or integrity', { version: '1.0.0' }],
    ['a link entry', { resolved: '../outside', link: true }],
    ['a bundled entry', { version: '1.0.0', inBundle: true }],
    ['an entry resolved from another host', registryEntry('a', { resolved: 'https://registry.npmjs.org.evil.example/a/-/a-1.0.0.tgz' })],
    ['an entry resolved over HTTP', registryEntry('a', { resolved: 'http://registry.npmjs.org/a/-/a-1.0.0.tgz' })],
    ['an entry resolved from a git URL', registryEntry('a', { resolved: 'git+ssh://git@github.com/evil/a.git#abc' })],
    ['an entry resolved from a file', registryEntry('a', { resolved: 'file:../a' })],
    ['an entry without integrity', registryEntry('a', { integrity: undefined })],
    ['an entry with a SHA-1 integrity', registryEntry('a', { integrity: 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=' })],
    ['an entry with a malformed SHA-512 integrity', registryEntry('a', { integrity: 'sha512-abc' })],
    [
      'an entry with a second hash after the SHA-512 one',
      registryEntry('a', { integrity: `${INTEGRITY} sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=` }),
    ],
  ] as const) {
    it(`reports ${what}`, () => {
      assert.deepEqual(unpinnedPackages({ '': root, 'node_modules/ok': registryEntry('ok'), 'node_modules/a': entry }), ['node_modules/a']);
    });
  }

  it('reports a workspace entry outside node_modules', () => {
    assert.deepEqual(unpinnedPackages({ '': root, 'packages/w': { name: 'w', version: '1.0.0' } }), ['packages/w']);
  });
});
