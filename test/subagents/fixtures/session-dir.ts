import { join } from 'node:path';
import { existingFile } from './existing-file.ts';

const PLACEHOLDER = '/sessions/';

/**
 * Tests name child session files under `/sessions`. A session's real subagent directory is known only once
 * its harness exists, so the harness maps such a path to the file of that name in `sessionDir`, created empty.
 */
export function inSessionDir<T>(sessionDir: string, file: T): T | string {
  if (typeof file !== 'string' || !file.startsWith(PLACEHOLDER)) return file;
  return existingFile(join(sessionDir, file.slice(PLACEHOLDER.length)));
}

/** `entries` with the `/sessions` session file of every run record mapped into `sessionDir`. */
export function entriesInSessionDir<E>(sessionDir: string, entries: readonly E[]): E[] {
  return entries.map((entry) => {
    const data = (entry as { data?: unknown }).data;
    if (typeof data !== 'object' || data === null || !('sessionFile' in data)) return entry;
    return { ...entry, data: { ...data, sessionFile: inSessionDir(sessionDir, data.sessionFile) } };
  });
}
