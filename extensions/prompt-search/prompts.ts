import { parseSkillBlock } from '@earendil-works/pi-coding-agent';
import { constants, type Dir, type Dirent } from 'node:fs';
import { open, opendir, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { singleLine } from '../../lib/terminal.ts';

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

type SessionFile = { path: string; mtimeMs: number; ctimeMs: number; size: number; dev: number; ino: number };

const MiB = 1024 * 1024;
/** Bytes read from session files in one scan, cached bytes included, allotted to the newest files first. */
export const MAX_SCAN_BYTES = 64 * MiB;
/** Bytes read from one session file in one scan, from its start. */
export const MAX_FILE_SCAN_BYTES = 16 * MiB;
/** Prompts a scan returns, the newest first. */
export const MAX_RETAINED_PROMPTS = 50_000;
/** UTF-8 bytes of the text of the prompts a scan returns. */
export const MAX_RETAINED_BYTES = 32 * MiB;
/** Directory entries a scan enumerates across the sessions root and every project folder, in file-system order. */
export const MAX_DIRECTORY_ENTRIES = 10_000;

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

/** Directory entries left to enumerate in one scan; `truncated` is set once an entry is left unread for lack of budget. */
type EntryBudget = { remaining: number; truncated: boolean };

/** The paths of the entries of `dir` that `keep` accepts, streamed so that at most `budget.remaining` are enumerated. */
async function listDir(dir: string, budget: EntryBudget, keep: (entry: Dirent) => boolean, signal?: AbortSignal): Promise<string[]> {
  const kept: string[] = [];
  let handle: Dir;
  try {
    handle = await opendir(dir);
  } catch {
    return kept;
  }
  try {
    for (;;) {
      signal?.throwIfAborted();
      if (budget.remaining <= 0) {
        budget.truncated = true;
        break;
      }
      // Reserved before the read, so concurrent listings cannot overrun the budget together.
      budget.remaining--;
      const entry = await handle.read();
      if (!entry) {
        budget.remaining++;
        break;
      }
      if (keep(entry)) kept.push(join(dir, entry.name));
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    // A directory that fails part-way contributes the entries listed before the failure.
  } finally {
    await handle.close().catch(() => {});
  }
  return kept;
}

async function sessionPaths({ root, grouped }: SessionsLocation, budget: EntryBudget, signal?: AbortSignal): Promise<string[]> {
  const jsonlIn = (dir: string) => listDir(dir, budget, (e) => e.isFile() && e.name.endsWith('.jsonl'), signal);
  if (!grouped) return jsonlIn(root);
  const folders = await listDir(root, budget, (e) => e.isDirectory(), signal);
  return (await mapLimit(folders, CONCURRENCY, jsonlIn, signal)).flat();
}

/** The session files to scan, chosen from `stat` metadata alone. */
async function selectSessions(
  location: SessionsLocation,
  lookback: Lookback | undefined,
  budget: EntryBudget,
  signal: AbortSignal,
): Promise<SessionFile[]> {
  const paths = await sessionPaths(location, budget, signal);
  const stats = await mapLimit(
    paths,
    CONCURRENCY,
    async (path) => {
      try {
        const { mtimeMs, ctimeMs, size, dev, ino } = await stat(path);
        return { path, mtimeMs, ctimeMs, size, dev, ino };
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

/** The prompts in the complete lines of the first `limit` bytes of a session file, and the `stat` metadata they were read under. */
type Parsed = {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  dev: number;
  ino: number;
  /** The bytes the scan that produced this allowed to be read, from the start of the file. */
  limit: number;
  /** The byte after the last complete line parsed. */
  offset: number;
  header: Header | null;
  prompts: SavedPrompt[];
  /** UTF-8 bytes of the text of `prompts`. */
  bytes: number;
};

const cache = new Map<string, Parsed>();

const NEWLINE = 0x0a;
const CHUNK = 64 * 1024;
/** The longest session line parsed; a longer line is skipped without being held in memory. */
export const MAX_LINE_BYTES = 1024 * 1024;

// Non-blocking, so a FIFO fails the identity check instead of waiting for a writer.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Parses the complete lines of the first `limit` bytes of `file` from its start, skipping lines longer than
 * MAX_LINE_BYTES. Undefined when the opened file is not the regular file `file` describes.
 */
async function parseFile(file: SessionFile, limit: number, signal?: AbortSignal): Promise<Parsed | undefined> {
  const handle = await open(file.path, OPEN_FLAGS);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino) return undefined;
    const buffer = Buffer.alloc(CHUNK);
    const { mtimeMs, ctimeMs, size, dev, ino } = file;
    const parsed: Parsed = { mtimeMs, ctimeMs, size, dev, ino, limit, offset: 0, header: null, prompts: [], bytes: 0 };
    let position = 0;
    // The start of a line that spans reads, assembled in place so a line at the limit is never copied twice: a parse
    // holds at most MAX_LINE_BYTES here plus one CHUNK read buffer. Allocated once a line first spans a read.
    let pending: Buffer | undefined;
    let pendingBytes = 0;
    // Set once the current line exceeds MAX_LINE_BYTES; its bytes are discarded up to the next newline.
    let skipping = false;
    while (position < limit) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, limit - position), position);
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
    return parsed;
  } finally {
    await handle.close();
  }
}

// Pi writes compact JSON; whitespace is allowed so that other writers are not skipped. Matching lines are still parsed.
const USER_ROLE = /"role"\s*:\s*"user"/;

/** The session a header line describes; null for a header Pi would not write, whose session is then skipped. */
function sessionHeader(line: string): Header | null {
  const header = parse(line);
  if (header?.type !== 'session') return null;
  // A legacy header has no id; any other non-string id is not coerced.
  const id = header.id === undefined ? '' : header.id;
  if (typeof id !== 'string') return null;
  return { cwd: typeof header.cwd === 'string' ? header.cwd : '', sessionId: id };
}

function consumeLine(parsed: Parsed, file: string, line: string): void {
  if (parsed.offset === 0) {
    parsed.header = sessionHeader(line);
    return;
  }
  // Skips assistant and tool entries, the bulk of a session, without parsing them.
  if (!parsed.header || !USER_ROLE.test(line)) return;
  const entry = parse(line);
  if (entry?.type !== 'message' || entry.message?.role !== 'user' || typeof entry.timestamp !== 'string') return;
  const text = promptText(entry.message.content);
  if (!text) return;
  parsed.prompts.push({ text, timestamp: entry.timestamp, ...parsed.header, sessionFile: file });
  parsed.bytes += Buffer.byteLength(text, 'utf8');
}

const SCAN_FAILURE_CODES = new Set(['EMFILE', 'ENFILE', 'ENOMEM']);

/** The prompts in the first `limit` bytes of `file`. */
async function sessionPrompts(file: SessionFile, limit: number, signal?: AbortSignal): Promise<SavedPrompt[]> {
  const cached = cache.get(file.path);
  if (
    cached &&
    cached.limit === limit &&
    cached.mtimeMs === file.mtimeMs &&
    // Unlike the modification time, the status-change time cannot be set back by the file's owner.
    cached.ctimeMs === file.ctimeMs &&
    cached.size === file.size &&
    cached.dev === file.dev &&
    cached.ino === file.ino
  ) {
    return cached.prompts;
  }
  let parsed: Parsed | undefined;
  try {
    parsed = await parseFile(file, limit, signal);
  } catch (error) {
    // An aborted scan leaves the cached entry valid for the next one.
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
function newestFirst(perFile: readonly SavedPrompt[][]): SavedPrompt[] {
  const all = perFile.flat();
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
  /**
   * Called before the scan resolves when a scan budget left part of the history out: the scanned bytes, the bytes of
   * one file, the returned prompts or their bytes, or the directory entries enumerated.
   */
  onTruncated?: () => void;
}

/** The longest newest-first prefix of `prompts` within MAX_RETAINED_PROMPTS and MAX_RETAINED_BYTES. */
function retained(prompts: SavedPrompt[]): { prompts: SavedPrompt[]; cut: boolean } {
  let bytes = 0;
  for (let i = 0; i < prompts.length; i++) {
    bytes += Buffer.byteLength(prompts[i].text, 'utf8');
    if (i >= MAX_RETAINED_PROMPTS || bytes > MAX_RETAINED_BYTES) return { prompts: prompts.slice(0, i), cut: true };
  }
  return { prompts, cut: false };
}

/**
 * Keeps cached only the longest prefix of `files`, newest first, whose prompts fit MAX_RETAINED_PROMPTS and
 * MAX_RETAINED_BYTES together, so the cache kept between scans is bounded by the retained budgets. Byte allotments
 * come from file sizes, so an evicted file is read again later and yields the same prompts.
 */
function retainCache(files: readonly SessionFile[]): void {
  let count = 0;
  let bytes = 0;
  let full = false;
  for (const file of files) {
    const entry = cache.get(file.path);
    if (!entry) continue;
    count += entry.prompts.length;
    bytes += entry.bytes;
    full ||= count > MAX_RETAINED_PROMPTS || bytes > MAX_RETAINED_BYTES;
    if (full) cache.delete(file.path);
  }
}

const PROGRESS_INTERVAL_MS = 100;

// Scans run one at a time, so overlapping invocations neither exceed the I/O bounds nor race on the cache.
let lastScan: Promise<unknown> = Promise.resolve();

/**
 * Every user prompt saved at `location`, newest first, within the scan budgets. With a `lookback`, only the
 * `maxSessions` most recently modified session files that were modified in the last `maxDays` days are read. The
 * prompts of the newest files, up to the retained budgets, are cached between calls, so those files are not reopened
 * while unchanged.
 */
export function collectPrompts(location: SessionsLocation, lookback?: Lookback, options: CollectOptions = {}): Promise<SavedPrompt[]> {
  const scan = lastScan.then(() => scanPrompts(location, lookback, options));
  lastScan = scan.catch(() => {});
  return scan;
}

async function scanPrompts(location: SessionsLocation, lookback: Lookback | undefined, options: CollectOptions): Promise<SavedPrompt[]> {
  const { onPrompts, onTruncated } = options;
  // Also stopped when `onPrompts` throws, so the scan rejects with that error instead of it escaping from a timer.
  const stop = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  signal.throwIfAborted();
  const entries: EntryBudget = { remaining: MAX_DIRECTORY_ENTRIES, truncated: false };
  const candidates = await selectSessions(location, lookback, entries, signal);
  signal.throwIfAborted();
  let truncated = entries.truncated;
  // Allotted by size rather than by bytes actually read, so a file served from the cache counts as well and a later
  // scan of unchanged files returns the same prompts.
  let remaining = MAX_SCAN_BYTES;
  const files: SessionFile[] = [];
  const limits: number[] = [];
  for (const file of candidates) {
    const limit = Math.min(file.size, MAX_FILE_SCAN_BYTES, remaining);
    if (limit < file.size) truncated = true;
    if (limit === 0) continue;
    remaining -= limit;
    files.push(file);
    limits.push(limit);
  }
  const selected = new Set(files.map((file) => file.path));
  for (const path of cache.keys()) if (!selected.has(path)) cache.delete(path);
  // The retained prompts so far, newest first, and the prompts of files read since they were last folded in. Folding
  // keeps each sort within twice MAX_RETAINED_PROMPTS plus one file's prompts: a prompt cut from `kept` is older than
  // MAX_RETAINED_PROMPTS others, or past the byte budget, and stays cut once more prompts are added.
  let kept: SavedPrompt[] = [];
  let cut = false;
  let unfolded: SavedPrompt[][] = [];
  let unfoldedCount = 0;
  const fold = () => {
    if (unfolded.length === 0) return;
    const next = retained(newestFirst([kept, ...unfolded]));
    kept = next.prompts;
    cut ||= next.cut;
    unfolded = [];
    unfoldedCount = 0;
  };
  // Updates after the first are spaced out, so the cost of folding for them stays bounded.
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
          fold();
          onPrompts?.(kept);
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
        const prompts = await sessionPrompts(file, limits[i], signal);
        if (prompts.length === 0) return;
        unfolded.push(prompts);
        unfoldedCount += prompts.length;
        if (unfoldedCount >= MAX_RETAINED_PROMPTS) fold();
        if (onPrompts) progress();
      },
      signal,
    );
  } finally {
    done = true;
    clearTimeout(flush);
    retainCache(files);
  }
  if (progressFailure) throw progressFailure.error;
  signal.throwIfAborted();
  fold();
  if (truncated || cut) onTruncated?.();
  return kept;
}

/** Terms of a query used for matching; later terms are ignored. */
export const MAX_QUERY_TERMS = 32;
/** UTF-16 units of a query read for terms; the rest is ignored. */
export const MAX_QUERY_CHARS = 1024;
/** UTF-16 units of a prompt's text, and of its working directory, that a query is matched against. */
export const MAX_SEARCH_CHARS = 64 * 1024;

/** The first MAX_QUERY_TERMS lowercased whitespace-separated terms of the first MAX_QUERY_CHARS of a search query. */
export function queryTerms(query: string): string[] {
  // Cut before lowercasing, which can lengthen the text.
  return query.slice(0, MAX_QUERY_CHARS).toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TERMS);
}

/** The lowercased start of the prompt text a query is matched against, together with `searchDirectory`. */
export function searchText(prompt: SavedPrompt): string {
  return prompt.text.slice(0, MAX_SEARCH_CHARS).toLowerCase();
}

/** The lowercased start of a working directory a query is matched against. */
export function searchDirectory(cwd: string): string {
  return cwd.slice(0, MAX_SEARCH_CHARS).toLowerCase();
}

/**
 * True when every term is contained in one of `haystacks`: the `searchText` of a prompt and the `searchDirectory` of
 * its working directory. They are searched apart so that a working directory shared by many prompts is lowercased once.
 */
export function matchesTerms(haystacks: string | readonly string[], terms: readonly string[]): boolean {
  const all = typeof haystacks === 'string' ? [haystacks] : haystacks;
  return terms.every((term) => all.some((haystack) => haystack.includes(term)));
}

/**
 * Keeps prompts whose text or working directory contains every whitespace-separated term, ignoring case, within the
 * query and search caps.
 */
export function filterPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const terms = queryTerms(query);
  if (terms.length === 0) return [...prompts];
  return prompts.filter((p) => matchesTerms([searchText(p), searchDirectory(p.cwd)], terms));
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
    project: singleLine(basename(prompt.cwd)) || '?',
    text: preview(prompt.text),
  };
}
