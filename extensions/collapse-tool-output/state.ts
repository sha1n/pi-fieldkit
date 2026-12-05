import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CollapseStyle, isLegacyStyle, isStyle } from './settings.ts';

export const STATE_FILE_NAME = 'collapse-tool-output.json';

/** The largest state file read; a larger one holds no usable style. */
export const MAX_STATE_FILE_BYTES = 4096;

/** The path of the file that stores the style switched to last: `<agentDir>/collapse-tool-output.json`. */
export function stateFilePath(agentDir: string): string {
  return join(agentDir, STATE_FILE_NAME);
}

/**
 * The style the last switch stored in `<agentDir>/collapse-tool-output.json`, or undefined when there is no usable one:
 * the file is missing, a symbolic link, not a regular file, or larger than MAX_STATE_FILE_BYTES. Never throws.
 */
export function readStoredStyle(agentDir: string): CollapseStyle | undefined {
  try {
    const text = readStateFile(stateFilePath(agentDir));
    if (text === undefined) return undefined;
    const stored: unknown = JSON.parse(text);
    const style = stored !== null && typeof stored === 'object' ? (stored as { style?: unknown }).style : undefined;
    if (isStyle(style)) return style;
    return isLegacyStyle(style) ? 'minimal' : undefined;
  } catch {
    return undefined;
  }
}

function readStateFile(path: string): string | undefined {
  // Opening a FIFO or a device can block or have effects, so the type is checked before the open; the descriptor
  // check below catches a path swapped in between, and non-blocking keeps a swapped-in FIFO from waiting for a writer.
  if (!lstatSync(path).isFile()) return undefined;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_STATE_FILE_BYTES + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(fd, buffer, filled, buffer.length - filled, null);
      if (read === 0) break;
      filled += read;
    }
    return filled > MAX_STATE_FILE_BYTES ? undefined : buffer.toString('utf8', 0, filled);
  } finally {
    closeSync(fd);
  }
}

/**
 * Stores `style` in `<agentDir>/collapse-tool-output.json`, creating the directory. Throws when it cannot write.
 * On failure it removes its temp file on a best-effort basis: when that removal fails too, it throws an
 * `AggregateError` of both errors whose message names the leftover temp file.
 */
export function writeStoredStyle(agentDir: string, style: CollapseStyle): void {
  mkdirSync(agentDir, { recursive: true });
  // Written beside the file and renamed over it, so another session never reads a partial file.
  // The name is random and created exclusively, so this write never takes over another writer's file.
  const temp = `${stateFilePath(agentDir)}.${randomBytes(8).toString('hex')}.tmp`;
  let created = false;
  try {
    const fd = openSync(temp, 'wx');
    created = true;
    try {
      writeFileSync(fd, `${JSON.stringify({ style })}\n`);
    } catch (error) {
      quietly(() => closeSync(fd));
      throw error;
    }
    closeSync(fd);
    renameSync(temp, stateFilePath(agentDir));
  } catch (error) {
    if (created) {
      try {
        rmSync(temp, { force: true });
      } catch (cleanupError) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new AggregateError([error, cleanupError], `${reason}; could not remove the temp file ${temp}`);
      }
    }
    throw error;
  }
}

/** Runs a cleanup step whose failure must not replace the error being reported. */
function quietly(step: () => void): void {
  try {
    step();
  } catch {
    // The caller rethrows the original error.
  }
}
