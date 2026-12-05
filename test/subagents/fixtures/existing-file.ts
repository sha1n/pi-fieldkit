import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** `file`, created empty with its directories unless it exists: a resume opens the session file a child wrote. */
export function existingFile(file: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '', { flag: 'a' });
  return file;
}
