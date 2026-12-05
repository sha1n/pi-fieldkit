import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { isRelative, moduleReferences, parseSources, shippedSources } from './helpers/sources.ts';

type Dependencies = Record<string, string>;

interface LockedPackage {
  resolved?: string;
  integrity?: string;
  hasInstallScript?: boolean;
}

const readJson = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

const packageJson: Record<string, unknown> = readJson('package.json');
const peerDependencies = (packageJson.peerDependencies ?? {}) as Dependencies;
const devDependencies = (packageJson.devDependencies ?? {}) as Dependencies;
const FLOOR_MANIFEST = 'ci/pi-floor/package.json';
const FLOOR_PI_PACKAGES = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-tui'];
const FLOOR_PI_VERSION = '1.7.0';
// pi 1.7.0 pins cross-spawn and minimatch to versions with high or critical advisories, fixed only in pi 1.8.0;
// pi 1.8.0's minimatch 11.0.9 has GHSA-3924-r96c-gp9w, fixed in 11.0.10.
// The floor tree runs only in CI, to test this package against the pi 1.7.0 API, so it takes the fixed versions.
const FLOOR_OVERRIDES = { 'cross-spawn': '7.1.2', minimatch: '11.0.10' };
const LOCKFILES = ['package-lock.json', 'ci/pi-floor/package-lock.json'];
// pi 1.8.0 pins minimatch 11.0.9 (GHSA-3924-r96c-gp9w). npm ignores overrides in installed packages, so these
// change only the development tree; each must be dropped once pi stops pinning the version it replaces.
const DEV_OVERRIDES = { minimatch: '11.0.10' };
const DEV_OVERRIDDEN_PINS = { minimatch: '11.0.9' };

const RUNTIME_DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies'];
const HOST_PACKAGES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
  'typebox',
];
const REGISTRY = 'https://registry.npmjs.org/';
// Each of these runs its own code during `npm ci`. Add one only after reading what its script does.
const INSTALL_SCRIPT_PACKAGES = ['protobufjs'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The package a bare specifier names: `@scope/name/sub` → `@scope/name`, `name/sub` → `name`. */
function packageName(specifier: string): string {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

/** Returns each import in `files` of a module that is neither relative, `node:*`, nor in `allowed`, as `name: specifier`. */
function foreignImports(files: Record<string, string>, allowed: string[]): string[] {
  return parseSources(files, (name, sourceFile) =>
    moduleReferences(sourceFile)
      .map((reference) => reference.specifier)
      .filter((specifier) => !isRelative(specifier) && !specifier.startsWith('node:'))
      .filter((specifier) => !allowed.includes(packageName(specifier)))
      .map((specifier) => `${name}: ${specifier}`),
  );
}

describe('package.json', () => {
  it('declares no runtime dependencies', () => {
    for (const field of RUNTIME_DEPENDENCY_FIELDS) {
      const value = packageJson[field] ?? {};
      assert.deepEqual(
        Array.isArray(value) ? value : Object.keys(value),
        [],
        `package.json "${field}" has entries. A runtime dependency needs the owner's explicit consent; ` +
          'with it, extend this test to allow the package by name.',
      );
    }
  });

  for (const [name, range] of Object.entries(peerDependencies)) {
    it(`declares the peer dependency ${name} as a host package, with any version, pinned for development`, () => {
      assert.ok(HOST_PACKAGES.includes(name), `pi does not supply ${name}; it supplies ${HOST_PACKAGES.join(', ')}`);
      assert.equal(range, '*', `the peerDependencies range of ${name}`);
      assert.match(
        devDependencies[name] ?? '',
        EXACT_VERSION,
        `devDependencies must pin ${name} to an exact version, so the typecheck resolves its types`,
      );
    });
  }

  it('overrides only the vulnerable versions pi pins', () => {
    assert.deepEqual(packageJson.overrides ?? {}, DEV_OVERRIDES, 'an override needs its reason in DEV_OVERRIDES');
    const piDependencies: Dependencies =
      readJson('package-lock.json').packages['node_modules/@earendil-works/pi-coding-agent'].dependencies;
    for (const [name, pin] of Object.entries(DEV_OVERRIDDEN_PINS)) {
      assert.equal(piDependencies[name], pin, `pi no longer pins ${name} ${pin}; drop its override`);
    }
  });

  it('pins the pi packages to one version', () => {
    const versions = Object.entries(devDependencies)
      .filter(([name]) => name.startsWith('@earendil-works/'))
      .map(([, version]) => version);
    assert.deepEqual([...new Set(versions)], versions.slice(0, 1), '@earendil-works/* devDependencies differ in version');
  });
});

describe('imports under extensions/ and lib/', () => {
  it('are recognized in every form, by package rather than by path', () => {
    const files: Record<string, string> = {
      'allowed.ts':
        "import { a } from './a.ts';\nimport { b } from 'node:fs';\nimport { c } from '@host/pkg/sub';\nimport d from 'host';\nexport { a, b, c, d };\n",
      'static.ts': "import x from 'left-pad';\nexport { x };\n",
      'side-effect.ts': "import '@scope/pkg/register';\n",
      're-export.ts': "export * from 'pkg/sub';\n",
      'dynamic.ts': "export const m = import('pkg');\n",
      'require.ts': "declare const require: (id: string) => unknown;\nexport const m = require('pkg');\n",
      'type.ts': "import type { T } from 'types-pkg';\nexport type U = import('other-types').U | T;\n",
      'builtin.ts': "import fs from 'fs';\nexport { fs };\n",
      'comment.ts': "// import 'pkg';\nexport const s = \"from 'pkg'\";\n",
    };
    assert.deepEqual(foreignImports(files, ['@host/pkg', 'host']), [
      'static.ts: left-pad',
      'side-effect.ts: @scope/pkg/register',
      're-export.ts: pkg/sub',
      'dynamic.ts: pkg',
      'require.ts: pkg',
      'type.ts: types-pkg',
      'type.ts: other-types',
      'builtin.ts: fs',
    ]);
  });

  it('name only node:* modules and peer dependencies', async () => {
    const offenders = foreignImports(await shippedSources(), Object.keys(peerDependencies));
    assert.deepEqual(
      offenders,
      [],
      `imports of modules that are neither node:* nor in peerDependencies:\n${offenders.join('\n')}\n` +
        "A runtime dependency needs the owner's explicit consent.",
    );
  });
});

// A fixed version keeps release bumps from touching the floor files.
const FLOOR_MANIFEST_VERSION = '0.0.0';

describe(FLOOR_MANIFEST, () => {
  it(`differs from package.json only in pinning ${FLOOR_PI_PACKAGES.join(' and ')} to ${FLOOR_PI_VERSION} and overriding vulnerable pins`, () => {
    const expected = structuredClone(packageJson) as { version: unknown; devDependencies: Dependencies; overrides?: Dependencies };
    expected.version = FLOOR_MANIFEST_VERSION;
    for (const name of FLOOR_PI_PACKAGES) expected.devDependencies[name] = FLOOR_PI_VERSION;
    expected.overrides = FLOOR_OVERRIDES;
    assert.deepEqual(
      readJson(FLOOR_MANIFEST),
      expected,
      `copy package.json to ${FLOOR_MANIFEST} with only the pi pins, FLOOR_OVERRIDES and version ${FLOOR_MANIFEST_VERSION} changed`,
    );
  });

  it('has a lockfile generated from it', () => {
    const floor = readJson(FLOOR_MANIFEST);
    const root = readJson('ci/pi-floor/package-lock.json').packages[''];
    for (const field of ['version', 'engines', 'devDependencies', 'peerDependencies']) {
      assert.deepEqual(root[field], floor[field], `run npm install --package-lock-only in ci/pi-floor (${field})`);
    }
  });
});

for (const lockfile of LOCKFILES) {
  describe(lockfile, () => {
    const lockedPackages: Record<string, LockedPackage> = readJson(lockfile).packages;

    it('resolves every package from the npm registry with an integrity hash', () => {
      const offenders = Object.entries(lockedPackages)
        .filter(([, locked]) => locked.resolved !== undefined)
        .filter(([, locked]) => !locked.resolved?.startsWith(REGISTRY) || !locked.integrity)
        .map(([path, locked]) => `${path}: ${locked.resolved}${locked.integrity ? '' : ' (no integrity)'}`);
      assert.deepEqual(offenders, []);
    });

    it('has install scripts only in the packages reviewed for them', () => {
      const names = Object.entries(lockedPackages)
        .filter(([, locked]) => locked.hasInstallScript === true)
        .map(([path]) => path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length));
      assert.deepEqual([...new Set(names)].sort(), INSTALL_SCRIPT_PACKAGES);
    });
  });
}
