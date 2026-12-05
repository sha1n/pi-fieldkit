import { randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { readRegularFile } from '../../lib/bounded-read.ts';

export const MAX_SOURCE_BYTES = 1024 * 1024;

/** One scanned entry; `path` is relative to the scan root. */
export type ScanItem =
  /** An entry that is not a real directory and whose name fails `include`; never opened. */
  | { kind: 'entry'; path: string }
  /** An included regular file no larger than `maxBytes`. */
  | { kind: 'file'; path: string; text: string }
  /** A scan directory reached through a link or a non-directory, or an included entry that is not a regular file or exceeds `maxBytes`. */
  | { kind: 'problem'; path: string; problem: string };

/**
 * Walks `dirs` below `root` without following links, yielding each entry as it is reached and reading only those whose
 * name passes `include`, one file at a time. Links are reported, never followed or opened.
 */
export async function* scanFiles(
  root: string,
  dirs: string[],
  include: (name: string) => boolean,
  maxBytes = MAX_SOURCE_BYTES,
): AsyncGenerator<ScanItem> {
  // Walked by hand: a recursive readdir descends into linked directories.
  const pending: string[] = [];
  for (const dir of dirs) {
    const linked = linkedDirectory(root, dir);
    if (linked === undefined) pending.push(join(root, dir));
    else yield { kind: 'problem', path: dir, problem: `${linked}: not a real directory` };
  }
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      const shown = relative(root, path);
      if (!include(entry.name)) {
        yield { kind: 'entry', path: shown };
        continue;
      }
      if (!entry.isFile()) {
        yield { kind: 'problem', path: shown, problem: `${shown}: not a regular file` };
        continue;
      }
      const text = await readRegularFile(path, maxBytes, false);
      if (text === undefined) yield { kind: 'problem', path: shown, problem: `${shown}: larger than ${maxBytes} bytes` };
      else yield { kind: 'file', path: shown, text };
    }
  }
}

/**
 * The first directory on the way from `root` down to `dir` (relative to `root`, inclusive) that is a link or not a
 * directory, as a path relative to `root`; undefined when every one is a real directory. Throws when one is missing,
 * or when `dir` is absolute or leaves `root`.
 */
export function linkedDirectory(root: string, dir: string): string | undefined {
  const normalized = normalize(dir);
  if (isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${sep}`)) throw new Error(`${dir}: not below ${root}`);
  let reached = '';
  for (const part of normalized.split(sep)) {
    if (part === '.' || part === '') continue;
    reached = join(reached, part);
    if (!lstatSync(join(root, reached)).isDirectory()) return reached;
  }
  return undefined;
}

function assertRealParents(root: string, path: string): void {
  const linked = linkedDirectory(root, dirname(path));
  if (linked !== undefined) throw new Error(`${path}: ${linked} is not a real directory`);
}

/**
 * The text of the regular file `path` (relative to `root`), reached through real directories only and opened without
 * following a link. Throws when a directory on the way is a link, the file is not a regular file, or it is longer
 * than `maxBytes`.
 */
export async function readFileBelow(root: string, path: string, maxBytes = MAX_SOURCE_BYTES): Promise<string> {
  assertRealParents(root, path);
  const text = await readRegularFile(join(root, path), maxBytes, false);
  if (text === undefined) throw new Error(`${path}: larger than ${maxBytes} bytes`);
  return text;
}

/**
 * Replaces the file `path` (relative to `root`) with `text`. Throws, writing nothing, when a directory on the way is a
 * link or something other than a regular file is at `path`. The text goes to a new, exclusively created file beside
 * `path` that is renamed over it, so a link put at `path` in between is replaced, never written through, and a
 * reader never sees a partial file. The temp file is removed when the write fails.
 */
export function replaceFileBelow(root: string, path: string, text: string): void {
  assertRealParents(root, path);
  const target = join(root, path);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing !== undefined && !existing.isFile()) throw new Error(`${path}: not a regular file`);
  const temp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx');
  try {
    try {
      writeFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
