import assert from 'node:assert/strict';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegularFile } from '../../../lib/bounded-read.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PI_PACKAGE = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent');
const MAX_MANIFEST_BYTES = 256 * 1024;

function readPiBin(manifest: string | undefined): string {
  assert.ok(manifest !== undefined, `pi's package.json is within ${MAX_MANIFEST_BYTES} bytes`);
  const bin = (JSON.parse(manifest) as { bin?: { pi?: unknown } }).bin?.pi;
  assert.equal(typeof bin, 'string', "pi's package.json names its pi binary");
  return bin as string;
}

function isBelow(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The canonical path of pi's binary, which the manifest names. The tests run Node on it, so both the named path and
 * its symlink target must lie inside the installed package (itself compared by its canonical path, since
 * `node_modules` may be linked) and the target must be a regular file.
 */
function containedPiCli(packageDir: string, bin: string): string {
  assert.ok(!bin.includes('\0') && !isAbsolute(bin), `pi's binary ${JSON.stringify(bin)} is a relative path`);
  const named = resolve(packageDir, bin);
  assert.ok(isBelow(resolve(packageDir), named), `pi's binary ${JSON.stringify(bin)} is inside ${packageDir}`);
  const packageReal = realpathSync(packageDir);
  const target = realpathSync(named);
  assert.ok(isBelow(packageReal, target), `pi's binary ${JSON.stringify(bin)} resolves inside ${packageReal}, not ${target}`);
  assert.ok(statSync(target).isFile(), `pi's binary ${target} is a regular file`);
  return target;
}

/** The installed pi's command-line entry point, for running a real pi with Node. */
export const PI_CLI = containedPiCli(
  PI_PACKAGE,
  readPiBin(await readRegularFile(join(PI_PACKAGE, 'package.json'), MAX_MANIFEST_BYTES, false)),
);
