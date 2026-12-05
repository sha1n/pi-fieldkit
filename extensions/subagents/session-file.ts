import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const SESSION_FILE_SUFFIX = '.jsonl';

/** The longest session file path kept, in UTF-8 bytes: PATH_MAX on Linux. */
export const MAX_SESSION_FILE_PATH_BYTES = 4096;

/** The largest session file the transcript viewer loads or a resume accepts. */
export const MAX_TRANSCRIPT_FILE_BYTES = 64 * 1024 * 1024;

/** A name usable as the directory subagent sessions live in. */
const STORAGE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** A session id as pi generates it. */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** pi's session file name, `<ISO timestamp with ':' and '.' replaced by '-'>_<session id>`, without `.jsonl`. */
const PI_SESSION_FILE_STEM = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(.+)$/;

/**
 * The name of the directory, next to the main session file, that holds the subagent sessions of that file, derived
 * from the file name alone: the session id when the file is named as pi names it, `<timestamp>_<id>.jsonl`;
 * otherwise the file name without `.jsonl` when it is a valid name and not shaped like a session id, so a custom
 * name cannot select the directory of a pi session. Undefined for any other name. The header id is not consulted:
 * a session file can carry any id, including that of a sibling session.
 */
export function sessionStorageId(mainSessionFile: string): string | undefined {
  const name = basename(mainSessionFile);
  if (!name.endsWith(SESSION_FILE_SUFFIX)) return undefined;
  const stem = name.slice(0, -SESSION_FILE_SUFFIX.length);
  const piId = PI_SESSION_FILE_STEM.exec(stem)?.[1];
  if (piId !== undefined && SESSION_ID_PATTERN.test(piId)) return piId;
  return STORAGE_ID_PATTERN.test(stem) && !SESSION_ID_PATTERN.test(stem) ? stem : undefined;
}

/**
 * `value` as the path of a subagent session file of the session whose subagent sessions live in `sessionDir`:
 * an absolute `.jsonl` path of at most MAX_SESSION_FILE_PATH_BYTES that resolves to a location below that
 * directory. Undefined for anything else, and always without a `sessionDir`. The value comes from a session file
 * or from a child process; `resolveSessionFile` checks it against the file system before it is used.
 */
export function subagentSessionFile(sessionDir: string | undefined, value: unknown): string | undefined {
  if (sessionDir === undefined || typeof value !== 'string') return undefined;
  if (Buffer.byteLength(value, 'utf8') > MAX_SESSION_FILE_PATH_BYTES) return undefined;
  if (value.includes('\0') || !isAbsolute(value) || !value.endsWith(SESSION_FILE_SUFFIX)) return undefined;
  const file = resolve(value);
  return isBelow(resolve(sessionDir), file) ? file : undefined;
}

function isBelow(dir: string, file: string): boolean {
  return file.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

export interface ResolvedSessionFile {
  /** The real path of the file, with no symbolic link in it. */
  path: string;
  /** The file as found at `path`, without following a link. */
  stats: BigIntStats;
}

/**
 * The real path of the session file `file` of the session whose subagent sessions live in `sessionDir` (as
 * `subagentSessionDir` derives it), checked at use. Rejects unless `file` passes `subagentSessionFile`, neither the
 * storage id component nor the `subagents` component of `sessionDir` is a symbolic link, and the real path of
 * `file` lies below the real path of `sessionDir`. The main session directory above may be reached through links,
 * as pi may be configured with one. The caller checks `stats` before it opens the file.
 */
export async function resolveSessionFile(sessionDir: string, file: string): Promise<ResolvedSessionFile> {
  const contained = subagentSessionFile(sessionDir, file);
  if (contained === undefined) throw new Error('the session file is not in the session directory');
  const [realDir, realFile] = await Promise.all([realSessionDir(sessionDir), realpath(contained)]);
  if (!isBelow(realDir, realFile)) throw new Error('the session file leads outside the session directory');
  return { path: realFile, stats: await lstat(realFile, { bigint: true }) };
}

/** The real path of a session file a resumed child may be given: a regular file of at most MAX_TRANSCRIPT_FILE_BYTES. */
export async function resumableSessionFile(sessionDir: string | undefined, file: string): Promise<string> {
  if (sessionDir === undefined) throw new Error('there is no session directory');
  const { path, stats } = await resolveSessionFile(sessionDir, file);
  if (!stats.isFile()) throw new Error('the session file is not a regular file');
  if (stats.size > BigInt(MAX_TRANSCRIPT_FILE_BYTES)) {
    throw new Error(`the session file is larger than ${MAX_TRANSCRIPT_FILE_BYTES / (1024 * 1024)} MiB`);
  }
  return path;
}

/** The real path of `sessionDir`, provided neither its storage id component nor its `subagents` component is a link. */
async function realSessionDir(sessionDir: string): Promise<string> {
  const dir = resolve(sessionDir);
  const [realDir, realParent] = await Promise.all([realpath(dir), realpath(dirname(dirname(dir)))]);
  if (realDir !== join(realParent, basename(dirname(dir)), basename(dir))) {
    throw new Error('the session directory is reached through a symbolic link');
  }
  return realDir;
}

/**
 * Creates the storage id and `subagents` components of `sessionDir` (as `subagentSessionDir` derives it) with mode
 * 0700 where absent, one at a time and without following a link, and checks that both are real directories. A fresh
 * launch calls it before it writes into the directory or hands it to a child.
 */
export async function ensureSessionDir(sessionDir: string): Promise<void> {
  const dir = resolve(sessionDir);
  for (const component of [dirname(dir), dir]) {
    try {
      await mkdir(component, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (!(await lstat(component)).isDirectory()) throw new Error('the session directory is reached through a symbolic link');
  }
  await realSessionDir(dir);
}
