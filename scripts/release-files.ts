import { fileURLToPath } from 'node:url';
import { readRegularFile } from '../lib/bounded-read.ts';
import { parseVersion } from './version.ts';

export const MAX_CHANGELOG_BYTES = 1024 * 1024;
export const MAX_PACKAGE_JSON_BYTES = 64 * 1024;

const CAPS = { 'CHANGELOG.md': MAX_CHANGELOG_BYTES, 'package.json': MAX_PACKAGE_JSON_BYTES } as const;

export type ReleaseFile = keyof typeof CAPS;

/**
 * The text of `name` in the checkout at `root`. Throws a fixed message, naming the file and its cap, unless it is a
 * regular file, not a symbolic link, of at most its cap; a FIFO or device is never opened.
 */
export async function readReleaseFile(root: URL, name: ReleaseFile): Promise<string> {
  const refused = new Error(`${name} must be a regular file of at most ${CAPS[name]} bytes.`);
  let text: string | undefined;
  try {
    text = await readRegularFile(fileURLToPath(new URL(name, root)), CAPS[name], false);
  } catch {
    throw refused;
  }
  if (text === undefined) throw refused;
  return text;
}

/** The `x.y.z` version in the text of a package.json, or undefined when it is unparsable or has no such version. */
export function packageVersion(packageJson: string): string | undefined {
  try {
    const version: unknown = JSON.parse(packageJson).version;
    return parseVersion(version) ? (version as string) : undefined;
  } catch {
    return undefined;
  }
}

/** The version of the checkout's package.json; throws a fixed message when it has no `x.y.z` version. */
export async function readPackageVersion(root: URL): Promise<string> {
  const version = packageVersion(await readReleaseFile(root, 'package.json'));
  if (!version) throw new Error('package.json version must have the form x.y.z.');
  return version;
}
