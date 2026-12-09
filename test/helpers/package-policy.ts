/** The fields of a `package-lock.json` `packages` entry that the package policy reads. */
export interface LockedPackage {
  name?: string;
  version?: string;
  resolved?: string;
  integrity?: string;
  hasInstallScript?: boolean;
  link?: boolean;
  inBundle?: boolean;
}

/** The root package scripts npm runs on its own during `npm ci`, `npm install`, `npm pack` or `npm publish`. */
export const ROOT_LIFECYCLE_SCRIPTS = [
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
] as const;

/** The names in `ROOT_LIFECYCLE_SCRIPTS` order that `manifest.scripts` declares, even as an empty string. */
export function rootLifecycleScripts(manifest: Record<string, unknown>): string[] {
  const scripts = manifest.scripts;
  if (typeof scripts !== 'object' || scripts === null) return [];
  return ROOT_LIFECYCLE_SCRIPTS.filter((name) => Object.hasOwn(scripts, name));
}

export interface ReviewedInstallScript {
  path: string;
  name: string;
  version: string;
  integrity: string;
}

// Add an entry only after reading what its install script does. CI installs with `--ignore-scripts`, so none of these
// runs there; the list keeps a new install script from entering the lockfiles unnoticed.
export const REVIEWED_INSTALL_SCRIPTS: readonly ReviewedInstallScript[] = [
  {
    path: 'node_modules/protobufjs',
    name: 'protobufjs',
    version: '7.6.6',
    integrity: 'sha512-dYDWdjSl5RNb7SgPxGQcRU+GtvP7s2fpkrY0r432PcOIaZ0/rBcxEZnQN67iJhFuQiVw754JDoPruPCNdGsbjg==',
  },
];

const NODE_MODULES = 'node_modules/';
const lockedName = (path: string, locked: LockedPackage) => locked.name ?? path.slice(path.lastIndexOf(NODE_MODULES) + NODE_MODULES.length);

/** The lockfile paths, in entry order, with an install script that no reviewed path, name, version and integrity match. */
export function unreviewedInstallScripts(
  packages: Record<string, LockedPackage>,
  reviewed: readonly ReviewedInstallScript[] = REVIEWED_INSTALL_SCRIPTS,
): string[] {
  return Object.entries(packages)
    .filter(([, locked]) => locked.hasInstallScript === true)
    .filter(
      ([path, locked]) =>
        !reviewed.some(
          (entry) =>
            entry.path === path &&
            entry.name === lockedName(path, locked) &&
            entry.version === locked.version &&
            entry.integrity === locked.integrity,
        ),
    )
    .map(([path]) => path);
}

const REGISTRY = 'https://registry.npmjs.org/';
const SHA512_INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;

/**
 * The lockfile paths, in entry order, other than the root `''`, not resolved from the npm registry with exactly one
 * SHA-512 integrity hash. Link, bundled and workspace entries have no such pin, so they are reported too.
 */
export function unpinnedPackages(packages: Record<string, LockedPackage>): string[] {
  return Object.entries(packages)
    .filter(([path]) => path !== '')
    .filter(
      ([, locked]) => !locked.resolved?.startsWith(REGISTRY) || locked.integrity === undefined || !SHA512_INTEGRITY.test(locked.integrity),
    )
    .map(([path]) => path);
}
