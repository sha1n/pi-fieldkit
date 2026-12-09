import { join } from 'node:path';
import { existingSessionFile } from './existing-file.ts';

const PLACEHOLDER = '/sessions/';

/**
 * Tests name child session files under `/sessions`. A session's real subagent directory is known only once
 * its harness exists, so the harness maps such a path to the file of that name in `sessionDir`, created with a
 * session header naming the parent's working directory `cwd`.
 */
export function inSessionDir<T>(sessionDir: string, file: T, cwd: string): T | string {
  if (typeof file !== 'string' || !file.startsWith(PLACEHOLDER)) return file;
  return existingSessionFile(join(sessionDir, file.slice(PLACEHOLDER.length)), cwd);
}

/** `entries` with the `/sessions` session file of every run record mapped into `sessionDir`. */
export function entriesInSessionDir<E>(sessionDir: string, entries: readonly E[], cwd: string): E[] {
  return entries.map((entry) => {
    const data = (entry as { data?: unknown }).data;
    if (typeof data !== 'object' || data === null || !('sessionFile' in data)) return entry;
    return { ...entry, data: { ...data, sessionFile: inSessionDir(sessionDir, data.sessionFile, cwd) } };
  });
}
