import { parseSkillBlock } from '@earendil-works/pi-coding-agent';
import { constants } from 'node:fs';
import { open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { singleLine, stripControlChars } from '../../lib/terminal.ts';

export type SavedPrompt = {
  text: string;
  /** ISO 8601 time of the session entry. */
  timestamp: string;
  /** Working directory of the session; empty for sessions that predate it. */
  cwd: string;
  sessionId: string;
  sessionFile: string;
};

/** `grouped` sessions sit one folder per working directory below `root`; otherwise directly in `root`. */
export type SessionsLocation = { root: string; grouped: boolean };

/** Mirrors pi's own `/resume` scope: every project under the agent directory, or only a custom session directory. */
export function sessionsLocation(sessionDir: string, agentDir: string): SessionsLocation {
  const agentSessions = join(resolve(agentDir), 'sessions');
  // `--no-session` reports an empty session directory; pi's `/resume` then falls back to the agent sessions.
  return sessionDir === '' || dirname(resolve(sessionDir)) === agentSessions
    ? { root: agentSessions, grouped: true }
    : { root: resolve(sessionDir), grouped: false };
}

/** Bounds on how much history is scanned; `null` lifts a bound. */
export type Lookback = { maxSessions: number | null; maxDays: number | null };

const DAY_MS = 24 * 60 * 60 * 1000;

type SessionFile = { path: string; mtimeMs: number; size: number; dev: number; ino: number };

// Bounds open file descriptors and directory handles so a large history cannot exhaust them (EMFILE).
const CONCURRENCY = 32;

/** Maps `items` with at most `limit` calls in flight; rejects with the first failure once in-flight calls settle. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        signal?.throwIfAborted();
        results[i] = await fn(items[i], i);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

async function sessionPaths({ root, grouped }: SessionsLocation, signal?: AbortSignal): Promise<string[]> {
  const jsonlIn = async (dir: string) => {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => join(dir, e.name));
    } catch {
      return [];
    }
  };
  if (!grouped) return jsonlIn(root);
  let folders: string[];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    folders = entries.filter((e) => e.isDirectory()).map((e) => join(root, e.name));
  } catch {
    return [];
  }
  return (await mapLimit(folders, CONCURRENCY, jsonlIn, signal)).flat();
}

/** The session files to scan, chosen from `stat` metadata alone. */
async function selectSessions(location: SessionsLocation, lookback: Lookback | undefined, signal: AbortSignal): Promise<SessionFile[]> {
  const paths = await sessionPaths(location, signal);
  const stats = await mapLimit(
    paths,
    CONCURRENCY,
    async (path) => {
      try {
        const { mtimeMs, size, dev, ino } = await stat(path);
        return { path, mtimeMs, size, dev, ino };
      } catch {
        return undefined;
      }
    },
    signal,
  );
  let files = stats.filter((file): file is SessionFile => file !== undefined);
  // Newest first, so the prompts shown while the scan runs are the most recent ones.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!lookback) return files;
  if (lookback.maxDays !== null) {
    const since = Date.now() - lookback.maxDays * DAY_MS;
    files = files.filter((file) => file.mtimeMs >= since);
  }
  return lookback.maxSessions === null ? files : files.slice(0, lookback.maxSessions);
}

type Part = { type?: unknown; text?: unknown };

function promptText(content: unknown): string {
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((part: Part) => part?.type === 'text' && typeof part.text === 'string')
            .map((part: Part) => part.text)
            .join('\n')
        : '';
  // Pi stores a `/skill:name args` prompt expanded to the skill's full instructions.
  const skill = parseSkillBlock(text);
  if (skill) return skill.userMessage ? `/skill:${skill.name} ${skill.userMessage}` : `/skill:${skill.name}`;
  return text.trim() ? text : '';
}

/** The fields read from an untrusted session line; each is type-checked before use. */
interface ParsedLine {
  type?: unknown;
  cwd?: unknown;
  id?: unknown;
  timestamp?: unknown;
  message?: { role?: unknown; content?: unknown } | null;
}

function parse(line: string): ParsedLine | undefined {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

type Header = { cwd: string; sessionId: string };

/**
 * What is known about a session file up to `offset`, the byte after its last complete line. `head` and `tail` hold
 * the bytes at the start of the file and just before `offset`, to recognise a file rewritten rather than appended.
 */
type Parsed = {
  mtimeMs: number;
  size: number;
  dev: number;
  ino: number;
  offset: number;
  head: Buffer;
  tail: Buffer;
  header: Header | null;
  prompts: SavedPrompt[];
};

const EMPTY: Parsed = {
  mtimeMs: 0,
  size: 0,
  dev: 0,
  ino: 0,
  offset: 0,
  head: Buffer.alloc(0),
  tail: Buffer.alloc(0),
  header: null,
  prompts: [],
};
const cache = new Map<string, Parsed>();

const NEWLINE = 0x0a;
const CHUNK = 64 * 1024;
/** The longest session line parsed; a longer line is skipped without being held in memory. */
export const MAX_LINE_BYTES = 1024 * 1024;
const WINDOW = 256;

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** True when the bytes `from` recorded are still in place, so the file was appended to rather than rewritten. */
async function unchangedPrefix(handle: FileHandle, file: SessionFile, from: Parsed): Promise<boolean> {
  if (from.offset === 0 || file.dev !== from.dev || file.ino !== from.ino || file.size <= from.size) return false;
  const head = await readAt(handle, 0, from.head.length);
  const tail = await readAt(handle, from.offset - from.tail.length, from.tail.length);
  return head.equals(from.head) && tail.equals(from.tail);
}

// Non-blocking, so a FIFO fails the identity check instead of waiting for a writer.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Parses the complete lines of `file` up to its `stat` size, skipping lines longer than MAX_LINE_BYTES. Pi only
 * appends to a session file, so a file that grew with its earlier bytes in place is read from where `cached` stopped;
 * any other change is parsed from the start. Undefined when the opened file is not the regular file `file` describes.
 */
async function parseFile(file: SessionFile, cached: Parsed | undefined, signal?: AbortSignal): Promise<Parsed | undefined> {
  const handle = await open(file.path, OPEN_FLAGS);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino) return undefined;
    const from = cached && (await unchangedPrefix(handle, file, cached)) ? cached : EMPTY;
    const parsed: Parsed = { ...from, mtimeMs: file.mtimeMs, size: file.size, dev: file.dev, ino: file.ino, prompts: [...from.prompts] };
    let position = from.offset;
    // The start of a line that spans reads, assembled in place so a line at the limit is never copied twice: a parse
    // holds at most MAX_LINE_BYTES here plus one CHUNK read buffer. Allocated once a line first spans a read.
    let pending: Buffer | undefined;
    let pendingBytes = 0;
    // Set once the current line exceeds MAX_LINE_BYTES; its bytes are discarded up to the next newline.
    let skipping = false;
    const buffer = Buffer.alloc(CHUNK);
    while (position < file.size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, file.size - position), position);
      if (bytesRead === 0) break;
      let start = 0;
      for (let end = buffer.indexOf(NEWLINE); end !== -1 && end < bytesRead; end = buffer.indexOf(NEWLINE, start)) {
        const line = buffer.subarray(start, end);
        if (!skipping && pendingBytes + line.length <= MAX_LINE_BYTES) {
          // Lines are split on bytes and decoded whole, so a character split across two reads stays intact.
          const whole = pendingBytes > 0 ? pending!.subarray(0, pendingBytes + line.copy(pending!, pendingBytes)) : line;
          consumeLine(parsed, file.path, whole.toString('utf8'));
        }
        pendingBytes = 0;
        skipping = false;
        start = end + 1;
        parsed.offset = position + start;
      }
      if (!skipping && start < bytesRead) {
        if (pendingBytes + bytesRead - start > MAX_LINE_BYTES) {
          pendingBytes = 0;
          skipping = true;
        } else {
          pending ??= Buffer.allocUnsafe(MAX_LINE_BYTES);
          pendingBytes += buffer.copy(pending, pendingBytes, start, bytesRead);
        }
      }
      position += bytesRead;
    }
    if (parsed.offset > from.offset) {
      if (from.offset === 0) parsed.head = await readAt(handle, 0, Math.min(WINDOW, parsed.offset));
      const length = Math.min(WINDOW, parsed.offset);
      parsed.tail = await readAt(handle, parsed.offset - length, length);
    }
    return parsed;
  } finally {
    await handle.close();
  }
}

// Pi writes compact JSON; whitespace is allowed so that other writers are not skipped. Matching lines are still parsed.
const USER_ROLE = /"role"\s*:\s*"user"/;

function consumeLine(parsed: Parsed, file: string, line: string): void {
  if (parsed.offset === 0) {
    const header = parse(line);
    parsed.header =
      header?.type === 'session' ? { cwd: typeof header.cwd === 'string' ? header.cwd : '', sessionId: String(header.id ?? '') } : null;
    return;
  }
  // Skips assistant and tool entries, the bulk of a session, without parsing them.
  if (!parsed.header || !USER_ROLE.test(line)) return;
  const entry = parse(line);
  if (entry?.type !== 'message' || entry.message?.role !== 'user' || typeof entry.timestamp !== 'string') return;
  const text = promptText(entry.message.content);
  if (!text) return;
  parsed.prompts.push({ text, timestamp: entry.timestamp, ...parsed.header, sessionFile: file });
}

const SCAN_FAILURE_CODES = new Set(['EMFILE', 'ENFILE', 'ENOMEM']);

async function sessionPrompts(file: SessionFile, signal?: AbortSignal): Promise<SavedPrompt[]> {
  const cached = cache.get(file.path);
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size && cached.dev === file.dev && cached.ino === file.ino) {
    return cached.prompts;
  }
  let parsed: Parsed | undefined;
  try {
    parsed = await parseFile(file, cached, signal);
  } catch (error) {
    // An aborted scan leaves the cached prefix valid for the next one.
    if (signal?.aborted) throw error;
    cache.delete(file.path);
    // A file the system refuses to open or read (deleted or replaced after it was listed, unreadable, failing I/O)
    // drops only its own prompts. Exhausted process or system resources are not the file's fault and fail the scan,
    // so results are not silently incomplete.
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && !SCAN_FAILURE_CODES.has(code)) return [];
    throw error;
  }
  if (!parsed) {
    cache.delete(file.path);
    return [];
  }
  cache.set(file.path, parsed);
  return parsed.prompts;
}

/** Newest first, without the copies a fork or clone makes of its source's entries. */
function newestFirst(perFile: readonly (SavedPrompt[] | undefined)[]): SavedPrompt[] {
  const all = perFile.flatMap((prompts) => prompts ?? []);
  // Files are read in modification-time order, which is not stable across file systems, so equal timestamps are
  // ordered by file path; the stable sort keeps one file's prompts in the order they were written.
  all.sort(
    (a, b) =>
      (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0) ||
      (a.sessionFile < b.sessionFile ? -1 : a.sessionFile > b.sessionFile ? 1 : 0),
  );
  const seen = new Set<string>();
  return all.filter((p) => {
    const key = `${p.timestamp}\0${p.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface CollectOptions {
  /** Stops the scan; `collectPrompts` then rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Receives every prompt read so far, newest first, as session files finish; not called after the scan ends. */
  onPrompts?: (prompts: SavedPrompt[]) => void;
}

const PROGRESS_INTERVAL_MS = 100;

// Scans run one at a time, so overlapping invocations neither exceed the I/O bounds nor race on the cache.
let lastScan: Promise<unknown> = Promise.resolve();

/**
 * Every user prompt saved at `location`, newest first. With a `lookback`, only the `maxSessions` most recently
 * modified session files that were modified in the last `maxDays` days are read. Prompts are cached per file
 * between calls, so an unchanged file is not reopened.
 */
export function collectPrompts(location: SessionsLocation, lookback?: Lookback, options: CollectOptions = {}): Promise<SavedPrompt[]> {
  const scan = lastScan.then(() => scanPrompts(location, lookback, options));
  lastScan = scan.catch(() => {});
  return scan;
}

async function scanPrompts(location: SessionsLocation, lookback: Lookback | undefined, options: CollectOptions): Promise<SavedPrompt[]> {
  const { onPrompts } = options;
  // Also stopped when `onPrompts` throws, so the scan rejects with that error instead of it escaping from a timer.
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  signal.throwIfAborted();
  const files = await selectSessions(location, lookback, signal);
  signal.throwIfAborted();
  const selected = new Set(files.map((file) => file.path));
  // Keeps the cache bounded by the lookback rather than by the whole history.
  for (const path of cache.keys()) if (!selected.has(path)) cache.delete(path);
  const perFile: (SavedPrompt[] | undefined)[] = new Array(files.length);
  // Each update re-sorts everything read so far, so updates after the first are spaced out to keep that cost bounded.
  let flush: NodeJS.Timeout | undefined;
  let lastFlush = -Infinity;
  let done = false;
  let progressFailure: { error: unknown } | undefined;
  const progress = () => {
    flush ??= setTimeout(
      () => {
        flush = undefined;
        lastFlush = performance.now();
        if (done || signal.aborted) return;
        try {
          onPrompts?.(newestFirst(perFile));
        } catch (error) {
          progressFailure = { error };
          stop.abort(error);
        }
      },
      Math.max(0, lastFlush + PROGRESS_INTERVAL_MS - performance.now()),
    );
  };
  try {
    await mapLimit(
      files,
      CONCURRENCY,
      async (file, i) => {
        perFile[i] = await sessionPrompts(file, signal);
        if (onPrompts && perFile[i].length > 0) progress();
      },
      signal,
    );
  } finally {
    done = true;
    clearTimeout(flush);
  }
  if (progressFailure) throw progressFailure.error;
  signal.throwIfAborted();
  return newestFirst(perFile);
}

/** The lowercased whitespace-separated terms of a search query. */
export function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** The lowercased text a query is matched against: the prompt and its working directory. */
export function searchText(prompt: SavedPrompt): string {
  return `${prompt.text}\n${prompt.cwd}`.toLowerCase();
}

/** True when `haystack`, as returned by `searchText`, contains every term. */
export function matchesTerms(haystack: string, terms: readonly string[]): boolean {
  return terms.every((term) => haystack.includes(term));
}

/** Keeps prompts whose text or working directory contains every whitespace-separated term, ignoring case. */
export function filterPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...prompts];
  return prompts.filter((p) => matchesTerms(searchText(p), terms));
}

const pad = (n: number) => String(n).padStart(2, '0');

const PREVIEW_LENGTH = 1024;
// Collapsing whitespace and stripping control characters shrinks the text, so more than the preview is sanitized.
const PREVIEW_SOURCE_LENGTH = 4 * PREVIEW_LENGTH;

function preview(text: string): string {
  const line = singleLine(text.slice(0, PREVIEW_SOURCE_LENGTH)).slice(0, PREVIEW_LENGTH);
  // A cut that splits a surrogate pair would leave half a character.
  return /[\ud800-\udbff]$/.test(line) ? line.slice(0, -1) : line;
}

/**
 * Display fields for one prompt, safe to print: single-line and without control characters. `text` is a preview of
 * at most 1024 characters.
 */
export function promptRow(prompt: SavedPrompt): { when: string; project: string; text: string } {
  const d = new Date(prompt.timestamp);
  const when = Number.isNaN(d.getTime())
    ? '????-??-?? ??:??'
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return {
    when,
    project: stripControlChars(basename(prompt.cwd)) || '?',
    text: preview(prompt.text),
  };
}
