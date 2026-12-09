// System prompt files hold the prompts of subagent definitions, and pi calls `process.exit` after its
// teardown, which can cut off their asynchronous removal. The paths this process still owns are
// therefore removed synchronously on `exit`. pi's `/reload` evaluates this module afresh, so the
// paths and the one `exit` handler live in a process-wide singleton.
import { lstatSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { lstat, rm, rmdir } from 'node:fs/promises';

const OWNED_KEY = Symbol.for('pi-fieldkit.subagents.prompt-cleanup');
const OWNED_VERSION = 3;

/** What was created at a path, so that whatever replaced it since is left alone. */
export interface OwnedIdentity {
  kind: 'file' | 'directory';
  dev: bigint;
  ino: bigint;
  /**
   * A file's change time once written, so that a new file on a reused inode does not match; absent for a directory,
   * whose change time moves with every entry added or removed, and for a file still being written.
   */
  ctimeNs?: bigint;
  /** The birth time, compared only when not zero, as where the platform reports none. */
  birthtimeNs?: bigint;
}

interface Owned {
  version: typeof OWNED_VERSION;
  paths: Map<string, OwnedIdentity>;
}

function owned(): Owned {
  const global = globalThis as Record<symbol, unknown>;
  const existing = global[OWNED_KEY] as Partial<Owned> | undefined;
  if (existing?.version === OWNED_VERSION) return existing as Owned;
  const created: Owned = { version: OWNED_VERSION, paths: new Map() };
  global[OWNED_KEY] = created;
  process.on('exit', () => removeOwned(created));
  return created;
}

function isSame(path: string, identity: OwnedIdentity): boolean {
  let stats: BigIntStats;
  try {
    stats = lstatSync(path, { bigint: true });
  } catch {
    return false;
  }
  return matches(stats, identity);
}

/** Whether `stats` describe what `identity` was recorded from. */
export function matches(stats: BigIntStats, identity: OwnedIdentity): boolean {
  const kindMatches = identity.kind === 'file' ? stats.isFile() : stats.isDirectory();
  if (!kindMatches || stats.dev !== identity.dev || stats.ino !== identity.ino) return false;
  if (identity.ctimeNs !== undefined && stats.ctimeNs !== identity.ctimeNs) return false;
  return !identity.birthtimeNs || stats.birthtimeNs === identity.birthtimeNs;
}

/** Never recursive: a directory is removed only once empty, so nothing that is not owned goes with it. */
function removeOwned({ paths }: Owned): void {
  const entries = [...paths];
  paths.clear();
  for (const [path, identity] of entries) {
    if (identity.kind !== 'file' || !isSame(path, identity)) continue;
    try {
      unlinkSync(path);
    } catch {}
  }
  const directories = entries.filter(([, identity]) => identity.kind === 'directory');
  directories.sort(([a], [b]) => b.length - a.length);
  for (const [path, identity] of directories) {
    if (!isSame(path, identity)) continue;
    try {
      rmdirSync(path);
    } catch {}
  }
}

/**
 * Removes what was created at `path` now, only when `path` still holds it, as `lstat` shows: a file is unlinked, a
 * directory removed only when empty. Leaves anything else. Rejects when `path` cannot be examined, other than because
 * it is gone, or when the removal fails, such as for a directory that is not empty, so that the caller keeps it owned
 * for the exit handler.
 */
export async function removeIfOwned(path: string, identity: OwnedIdentity): Promise<void> {
  let stats: BigIntStats;
  try {
    stats = await lstat(path, { bigint: true });
  } catch (error) {
    // Only a path that is gone needs no removal; after any other failure the exit handler tries again.
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  if (!matches(stats, identity)) return;
  await (identity.kind === 'file' ? rm(path) : rmdir(path));
}

/** Removes what was created at `path`, if it is still there, when the process exits, unless it is disowned first. */
export function ownAtExit(path: string, identity: OwnedIdentity): void {
  owned().paths.set(path, identity);
}

/** Leaves `path` alone at exit, as once its asynchronous removal has succeeded. */
export function disownAtExit(path: string): void {
  owned().paths.delete(path);
}

/** The identity of what `stats` describes, as from the `fstat` of a created file or the `lstat` of a created directory. */
export function identityOf(stats: BigIntStats): OwnedIdentity | undefined {
  if (stats.isFile()) {
    return { kind: 'file', dev: stats.dev, ino: stats.ino, ctimeNs: stats.ctimeNs, birthtimeNs: stats.birthtimeNs };
  }
  if (stats.isDirectory()) return { kind: 'directory', dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
  return undefined;
}
