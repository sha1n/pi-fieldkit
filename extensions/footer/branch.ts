import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The most bytes read from a `HEAD` or `.git` file; a larger file is treated as unreadable. */
export const MAX_HEAD_BYTES = 4 * 1024;

/** How often the footer reads HEAD again, in milliseconds. */
export const BRANCH_POLL_MS = 1000;

const BRANCH_PREFIX = 'ref: refs/heads/';
const GITDIR_PREFIX = 'gitdir: ';

/**
 * The branch checked out in the repository containing `cwd`, resolved as pi's footer data provider does: the
 * branch name, `"detached"` for any HEAD that does not name a local branch, or `null` outside a repository or
 * when HEAD is missing, unreadable, not a regular file or over `MAX_HEAD_BYTES`. Never runs git: the reftable
 * `.invalid` sentinel, which pi resolves by running git, reports `"detached"`.
 */
export function readGitBranch(cwd: string): string | null {
  const headPath = findHead(cwd);
  if (headPath === null) return null;
  const content = readBounded(headPath)?.trim();
  if (content === undefined) return null;
  if (!content.startsWith(BRANCH_PREFIX)) return 'detached';
  const branch = content.slice(BRANCH_PREFIX.length);
  return branch === '.invalid' ? 'detached' : branch;
}

function findHead(cwd: string): string | null {
  for (let dir = cwd; ; ) {
    const gitPath = join(dir, '.git');
    const stat = statOrUndefined(gitPath);
    if (stat?.isDirectory()) return existing(join(gitPath, 'HEAD'));
    if (stat?.isFile()) {
      const content = readBounded(gitPath);
      if (content === undefined) return null;
      const trimmed = content.trim();
      if (trimmed.startsWith(GITDIR_PREFIX)) return existing(join(resolve(dir, trimmed.slice(GITDIR_PREFIX.length).trim()), 'HEAD'));
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function statOrUndefined(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function existing(path: string): string | null {
  return statOrUndefined(path) ? path : null;
}

/**
 * The UTF-8 content of the regular file at `path`, or `undefined` when it cannot be opened, is not a regular file
 * or exceeds `MAX_HEAD_BYTES`. O_NONBLOCK keeps the open from waiting for a FIFO writer; the type is checked on the
 * opened descriptor so a swap after a path check cannot substitute a special file.
 */
function readBounded(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_HEAD_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > MAX_HEAD_BYTES ? undefined : buffer.toString('utf8', 0, length);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
