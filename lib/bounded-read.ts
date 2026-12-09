import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, stat, type FileHandle } from 'node:fs/promises';

/** What a file that grew since it was examined is read in, beyond its examined size. */
const GROWTH_CHUNK_BYTES = 64 * 1024;

/**
 * The text of `file`, or undefined when it is longer than `maxBytes`. Throws unless the opened file is the
 * regular file `examined` describes, so a path swapped after the check is not read. Without `followLinks`,
 * a symbolic link as the last path component is not opened where the platform can refuse it.
 * The caller decides from `examined` that the file is regular before calling: opening a FIFO or a device
 * can block or have effects. `onRead` receives the number of bytes read when the text is returned.
 */
export async function readExamined(
  file: string,
  examined: Pick<BigIntStats, 'dev' | 'ino' | 'size'>,
  maxBytes: number,
  followLinks: boolean,
  signal?: AbortSignal,
  onRead?: (bytes: number) => void,
): Promise<string | undefined> {
  const handle = await openNonBlocking(file, followLinks);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== examined.dev || opened.ino !== examined.ino) {
      throw new Error('the file changed while it was being read');
    }
    return await readCapped(handle, maxBytes, examined.size, signal, onRead);
  } finally {
    await handle.close();
  }
}

/**
 * The text of the regular file `file`, or undefined when it is longer than `maxBytes`. Throws when it cannot be
 * opened or is not a regular file. The type is checked before the open, so a FIFO or a device is never opened,
 * and again on the opened descriptor, so a path swapped in between is not read.
 * Without `followLinks`, a symbolic link as the last path component is neither followed nor opened.
 */
export async function readRegularFile(
  file: string,
  maxBytes: number,
  followLinks: boolean,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return await withRegularFile(file, followLinks, (handle, size) => readCapped(handle, maxBytes, size, signal));
}

/**
 * At most the first `maxBytes` bytes of the regular file `file`, fewer when it is shorter, with the checks of
 * `readRegularFile`.
 */
export async function readRegularFilePrefix(file: string, maxBytes: number, followLinks: boolean): Promise<Buffer> {
  return await withRegularFile(file, followLinks, (handle, size) => readUpTo(handle, maxBytes, size, undefined));
}

async function withRegularFile<T>(file: string, followLinks: boolean, read: (handle: FileHandle, size: bigint) => Promise<T>): Promise<T> {
  if (!(await (followLinks ? stat : lstat)(file)).isFile()) throw new Error('not a regular file');
  const handle = await openNonBlocking(file, followLinks);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw new Error('not a regular file');
    return await read(handle, opened.size);
  } finally {
    await handle.close();
  }
}

// Non-blocking, so a FIFO fails the regular-file test instead of waiting for a writer.
function openNonBlocking(file: string, followLinks: boolean): Promise<FileHandle> {
  return open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (followLinks ? 0 : (constants.O_NOFOLLOW ?? 0)));
}

async function readCapped(
  handle: FileHandle,
  maxBytes: number,
  expectedSize: bigint,
  signal: AbortSignal | undefined,
  onRead?: (bytes: number) => void,
): Promise<string | undefined> {
  const content = await readUpTo(handle, maxBytes + 1, expectedSize, signal);
  if (content.length > maxBytes) return undefined;
  onRead?.(content.length);
  return content.toString('utf8');
}

/** At most `limit` bytes from the start of the file, allocated as they are found rather than up front. */
async function readUpTo(handle: FileHandle, limit: number, expectedSize: bigint, signal: AbortSignal | undefined): Promise<Buffer> {
  const expected = expectedSize < BigInt(limit) ? Number(expectedSize) + 1 : limit;
  const chunks: Buffer[] = [];
  let total = 0;
  for (let atEnd = false; !atEnd && total < limit; ) {
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(expected - total, GROWTH_CHUNK_BYTES), limit - total));
    let filled = 0;
    while (filled < chunk.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, null);
      if (bytesRead === 0) {
        atEnd = true;
        break;
      }
      filled += bytesRead;
    }
    chunks.push(chunk.subarray(0, filled));
    total += filled;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}
