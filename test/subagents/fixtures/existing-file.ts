import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** `file`, created empty with its directories (private, as the extension creates them) unless it exists: a resume opens the session file a child wrote. */
export function existingFile(file: string): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, '', { flag: 'a' });
  return file;
}

/** The header of a child session file, as pi writes it, for a child that ran in `cwd`. */
export function sessionHeaderLine(cwd: string): string {
  return `${JSON.stringify({ type: 'session', version: 3, id: '0198c0de-0000-7000-8000-00000000c41d', timestamp: '2026-01-01T00:00:00.000Z', cwd })}\n`;
}

/**
 * `file`, created with its private directories and a session header naming `cwd` unless it exists: the session file a child
 * of a parent in `cwd` wrote, which the extension resumes only in that project.
 */
export function existingSessionFile(file: string, cwd: string): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, sessionHeaderLine(cwd), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return file;
}
