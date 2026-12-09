/**
 * The most entries a walked branch may hold: a pi entry line is at least 64 bytes, so a session file of at most
 * 64 MiB (the subagents' `MAX_TRANSCRIPT_FILE_BYTES`, which `lib/` does not import from `extensions/`) holds no more.
 */
export const MAX_SESSION_BRANCH_ENTRIES = (64 * 1024 * 1024) / 64;

export type SessionBranchFailure = 'invalid-entry' | 'cycle' | 'dangling-parent' | 'missing-leaf' | 'too-long';

export type SessionBranch = { ok: true; branch: Record<string, unknown>[] } | { ok: false; reason: SessionBranchFailure };

const isEntry = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const hasId = (value: unknown): value is Record<string, unknown> & { id: string } =>
  isEntry(value) && typeof value.id === 'string' && value.id !== '';

/**
 * The session entries from the root to `leafId`, as pi's projection walks them, or why the walk is unsafe. An
 * `undefined` leaf is the last entry, as in pi; a `null` leaf, or no entries, is an empty branch. Every entry on the
 * branch is an object with a non-empty string `id` and a `parentId` that is a string or `null`; a repeated id, a
 * parent no entry has, or more than MAX_SESSION_BRANCH_ENTRIES entries fails the walk. Entries off the branch are not
 * checked. Runs in time linear in the number of entries.
 */
export function sessionBranch(entries: readonly unknown[], leafId?: string | null): SessionBranch {
  if (leafId === null || entries.length === 0) return { ok: true, branch: [] };
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of entries) if (hasId(entry)) byId.set(entry.id, entry);
  let current: unknown;
  if (leafId === undefined) current = entries.at(-1);
  else {
    current = byId.get(leafId);
    if (current === undefined) return { ok: false, reason: 'missing-leaf' };
  }
  const path: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (;;) {
    if (!hasId(current)) return { ok: false, reason: 'invalid-entry' };
    const { id, parentId } = current;
    if (parentId !== null && typeof parentId !== 'string') return { ok: false, reason: 'invalid-entry' };
    if (seen.has(id)) return { ok: false, reason: 'cycle' };
    if (path.length === MAX_SESSION_BRANCH_ENTRIES) return { ok: false, reason: 'too-long' };
    seen.add(id);
    path.push(current);
    if (parentId === null) break;
    current = byId.get(parentId);
    if (current === undefined) return { ok: false, reason: 'dangling-parent' };
  }
  return { ok: true, branch: path.reverse() };
}
