import type { BigIntStats, Stats } from 'node:fs';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { readExamined, readRegularFilePrefix } from '../../lib/bounded-read.ts';
import { MAX_SESSION_BRANCH_ENTRIES, sessionBranch } from '../../lib/session-branch.ts';

const SESSION_FILE_SUFFIX = '.jsonl';

/** The longest session file path kept, in UTF-8 bytes: PATH_MAX on Linux. */
export const MAX_SESSION_FILE_PATH_BYTES = 4096;

/** The largest session file the transcript viewer loads or a resume accepts. */
export const MAX_TRANSCRIPT_FILE_BYTES = 64 * 1024 * 1024;

/** Why a session file whose active branch pi's projection cannot walk safely is not loaded or resumed. */
export const INVALID_ENTRY_TREE = 'the session file holds an invalid entry tree';

/** The longest session header line a resume reads: room for a header with two paths of MAX_SESSION_FILE_PATH_BYTES. */
export const MAX_SESSION_HEADER_BYTES = 64 * 1024;

/** A Windows drive root, or a UNC share with a non-empty server and share, in either separator style. */
const WIN32_FULLY_QUALIFIED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

/** A Win32 device namespace prefix, `\\?\` or `\\.\`, in either separator style. */
const WIN32_DEVICE_PATH = /^[\\/]{2}[?.][\\/]/;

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

/** Why a session file is not read or resumed for a run when another run of the same parent owns it. */
export const SESSION_FILE_OF_ANOTHER_RUN = 'the session file belongs to another subagent';

/** What one run may read of the session files that the runs of its parent claim. */
export interface SessionFileGuard {
  /** Whether a run other than this one claimed the session file path `path`, as `subagentSessionFile` spells it. */
  claimedByAnother(path: string): boolean;
  /**
   * Throws SESSION_FILE_OF_ANOTHER_RUN when another run claimed the path of `file`, as `resolveSessionFile` resolved
   * it, or its device and inode.
   */
  check(file: ResolvedSessionFile): void;
}

/** Why a session file is refused when it is not reached by its own path below the session directory. */
export const SESSION_FILE_THROUGH_LINK = 'the session file is reached through a symbolic link';

/**
 * The session file `file` of the session whose subagent sessions live in `sessionDir` (as `subagentSessionDir`
 * derives it), checked at use. Rejects unless `file` passes `subagentSessionFile`, neither the storage id component
 * nor the `subagents` component of `sessionDir` is a symbolic link, the real path of `file` is the real path of
 * `sessionDir` joined with the path of `file` below it, so no symbolic link below `sessionDir` leads to it, and it
 * is a regular file with one link. The main session directory above may be reached through links, as pi may be
 * configured with one. A file reached through a link is refused with SESSION_FILE_OF_ANOTHER_RUN when its real path,
 * spelled below `sessionDir`, is a path `claimedByAnother` reports, otherwise with SESSION_FILE_THROUGH_LINK.
 */
export async function resolveSessionFile(
  sessionDir: string,
  file: string,
  claimedByAnother?: (path: string) => boolean,
): Promise<ResolvedSessionFile> {
  const contained = subagentSessionFile(sessionDir, file);
  if (contained === undefined) throw new Error('the session file is not in the session directory');
  const [realDir, realFile] = await Promise.all([realSessionDir(sessionDir), realpath(contained)]);
  if (!isBelow(realDir, realFile)) throw new Error('the session file leads outside the session directory');
  const dir = resolve(sessionDir);
  if (realFile !== join(realDir, relative(dir, contained))) {
    const claimed = claimedByAnother?.(join(dir, relative(realDir, realFile))) === true;
    throw new Error(claimed ? SESSION_FILE_OF_ANOTHER_RUN : SESSION_FILE_THROUGH_LINK);
  }
  const stats = await lstat(realFile, { bigint: true });
  if (!stats.isFile()) throw new Error('the session file is not a regular file');
  // A second name for the file, which may lie anywhere on its file system, cannot be compared against other runs' files.
  if (stats.nlink > 1n) throw new Error('the session file has more than one link');
  return { path: realFile, stats };
}

/**
 * The real path and stats of a session file a resumed child may be given, as `resolveSessionFile` checks it and
 * `guard` accepts it before anything of it is read: a file of at most MAX_TRANSCRIPT_FILE_BYTES whose entries, as
 * `parseSessionFileEntries` reads them, pass `hasValidEntryTree`.
 */
export async function resumableSessionFile(
  sessionDir: string | undefined,
  file: string,
  guard?: SessionFileGuard,
): Promise<ResolvedSessionFile> {
  if (sessionDir === undefined) throw new Error('there is no session directory');
  const resolved = await resolveSessionFile(sessionDir, file, guard && ((path) => guard.claimedByAnother(path)));
  // Another run's file is refused for being its, whatever its size or content.
  guard?.check(resolved);
  const { path, stats } = resolved;
  const tooLarge = `the session file is larger than ${MAX_TRANSCRIPT_FILE_BYTES / (1024 * 1024)} MiB`;
  if (stats.size > BigInt(MAX_TRANSCRIPT_FILE_BYTES)) throw new Error(tooLarge);
  let content: string | undefined;
  try {
    content = await readExamined(path, stats, MAX_TRANSCRIPT_FILE_BYTES, false);
  } catch {
    throw new Error('the session file cannot be read');
  }
  if (content === undefined) throw new Error(tooLarge);
  if (!hasValidEntryTree(await parseSessionFileEntries(content))) throw new Error(INVALID_ENTRY_TREE);
  return resolved;
}

/** Characters of a session file parsed between two yields to the event loop. */
const PARSE_CHUNK_CHARS = 256 * 1024;

/**
 * The entries pi 1.8.0 loads from a session file holding `content` (`loadEntriesFromFile`), header included: each line
 * between `\n`s that is not blank after `trim()` is parsed untrimmed, and a line that does not parse or parses to a falsy
 * value is skipped. Empty unless the first entry is a `session` header with a string `id`. Yields between chunks.
 */
export async function parseSessionFileEntries(content: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  let parsedChars = 0;
  for (let lineStart = 0; lineStart <= content.length; ) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? content.length : newline;
    const line = content.slice(lineStart, lineEnd);
    parsedChars += lineEnd - lineStart + 1;
    lineStart = lineEnd + 1;
    if (line.trim() !== '') {
      try {
        const entry: unknown = JSON.parse(line);
        if (entry) entries.push(entry);
      } catch {
        // pi skips a malformed line.
      }
    }
    if (parsedChars >= PARSE_CHUNK_CHARS) {
      parsedChars = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  const header = entries[0] as { type?: unknown; id?: unknown } | undefined;
  if (header === undefined) return entries;
  return header.type === 'session' && typeof header.id === 'string' ? entries : [];
}

const isSessionEntry = (entry: unknown): boolean => (entry as { type?: unknown }).type === 'session';

/**
 * Whether pi's walk of the loaded `entries` from the last non-header entry to the root is bounded. Pi's walk does not
 * detect a cycle, so the branch must pass `sessionBranch`. A file whose header version is below 2 is relinked by pi's
 * migration into one chain in file order, so only its entry count is checked, and every entry must be a plain object,
 * which that migration assigns an id and a parent to. A version that is present must be a number: pi compares it with
 * `<`, whose coercion of any other value can throw or pass a value that is not a version.
 */
function hasValidEntryTree(entries: readonly unknown[]): boolean {
  const header = entries.find(isSessionEntry) as { version?: unknown } | undefined;
  const branchEntries = entries.filter((entry) => !isSessionEntry(entry));
  if (header === undefined) return sessionBranch(branchEntries).ok;
  if (header.version !== undefined && typeof header.version !== 'number') return false;
  if ((header.version ?? 1) < 2) {
    return branchEntries.length <= MAX_SESSION_BRANCH_ENTRIES && branchEntries.every(isPlainObject);
  }
  return sessionBranch(branchEntries).ok;
}

const isPlainObject = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Whether `headerCwd`, the cwd of a session header, names `parentCwd`: it is absolute for `platform` and resolves
 * lexically, by that platform's rules and without following links, to the same path as `parentCwd`. On Windows it must
 * also be fully qualified: a drive root (`C:\`) or a complete UNC share (`\\server\share`), not a device path.
 */
export function isSameProjectCwd(headerCwd: string, parentCwd: string, platform: NodeJS.Platform = process.platform): boolean {
  const path = platform === 'win32' ? win32 : posix;
  if (!path.isAbsolute(headerCwd)) return false;
  // pi rewrites shell drive spellings such as `/c/proj` to `C:\proj` on Windows, while Node resolves any path that is not
  // fully qualified against the process cwd or current drive.
  // Only conventional drive-root and UNC-share spellings are accepted, so any other form, device paths included, fails closed.
  if (platform === 'win32' && (!WIN32_FULLY_QUALIFIED.test(headerCwd) || WIN32_DEVICE_PATH.test(headerCwd))) return false;
  return path.resolve(headerCwd) === path.resolve(parentCwd);
}

/**
 * Rejects unless the first line of the session file `file` is a session header whose `cwd` passes `isSameProjectCwd`
 * for `projectDir`. The line is not searched for past blank or malformed lines. Each error is a fixed text that names
 * no path, file content or system error.
 */
export async function assertSessionOfProject(file: string, projectDir: string): Promise<void> {
  let prefix: Buffer;
  try {
    prefix = await readRegularFilePrefix(file, MAX_SESSION_HEADER_BYTES + 1, false);
  } catch {
    throw new Error('the session file cannot be read');
  }
  const end = prefix.indexOf(0x0a);
  if (end === -1 && prefix.length > MAX_SESSION_HEADER_BYTES) {
    throw new Error(`the session header is longer than ${MAX_SESSION_HEADER_BYTES / 1024} KiB`);
  }
  const header = parseHeader(prefix.subarray(0, end === -1 ? prefix.length : end).toString('utf8'));
  if (header === undefined) throw new Error('the session file does not start with a session header');
  if (!isSameProjectCwd(header.cwd, projectDir)) throw new Error('the session belongs to another project');
}

function parseHeader(line: string): { cwd: string } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, id, cwd } = value as Record<string, unknown>;
  if (type !== 'session' || typeof id !== 'string' || typeof cwd !== 'string' || cwd === '') return undefined;
  return { cwd };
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

/** Why a directory that would hold a prompt file is refused. */
export const PROMPT_DIR_NOT_PRIVATE = 'the prompt directory is not private';

/**
 * Throws PROMPT_DIR_NOT_PRIVATE unless `stats` describe a directory owned by the user of this process with no group
 * or other permission bits. Does nothing on Windows, where POSIX owner and mode bits do not apply.
 */
export function assertPrivateDir(stats: Stats | BigIntStats): void {
  if (process.platform === 'win32') return;
  if (!stats.isDirectory() || Number(stats.uid) !== process.getuid?.() || (Number(stats.mode) & 0o077) !== 0) {
    throw new Error(PROMPT_DIR_NOT_PRIVATE);
  }
}

/**
 * Creates the storage id and `subagents` components of `sessionDir` (as `subagentSessionDir` derives it) with mode
 * 0700 where absent, one at a time and without following a link, and checks that both are real directories, owned
 * by this process's user, with no group or other permission bits (`assertPrivateDir`). An existing component is
 * refused rather than changed. A fresh launch calls it before it writes into the directory or hands it to a child.
 */
export async function ensureSessionDir(sessionDir: string): Promise<void> {
  const dir = resolve(sessionDir);
  for (const component of [dirname(dir), dir]) {
    try {
      await mkdir(component, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stats = await lstat(component);
    if (!stats.isDirectory()) throw new Error('the session directory is reached through a symbolic link');
    assertPrivateDir(stats);
  }
  await realSessionDir(dir);
}
