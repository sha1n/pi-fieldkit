import type { Citation, SearchResult } from './search.ts';

export const MAX_SOURCES = 20;
export const MAX_ANSWER_BYTES = 16 * 1024;
export const MAX_SOURCES_BYTES = 4 * 1024;

export const MAX_DETAILS_BYTES = 8 * 1024;
const MAX_DETAIL_ITEMS = 20;
const MAX_DETAIL_TEXT_BYTES = 256;
const MAX_DETAIL_URL_BYTES = 1024;
const DETAIL_LIST_SHARES = { queries: 2, sources: 2, citations: 3 };

export interface Details {
  model: string;
  queries: string[];
  sources: string[];
  citations: Citation[];
  usage?: SearchResult['usage'];
  durationMs: number;
}

const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
const jsonBytes = (value: unknown) => byteLength(JSON.stringify(value));

/** Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/** Cuts `text` so its JSON-escaped form, without quotes, is at most `maxBytes`, never splitting a code point. */
function truncateJson(text: string, maxBytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    const size = jsonBytes(char) - 2;
    if (used + size > maxBytes) break;
    used += size;
    end += char.length;
  }
  return text.slice(0, end);
}

/** The answer, with its truncation marker when cut, within MAX_ANSWER_BYTES. */
function boundAnswer(answer: string): string {
  const size = byteLength(answer);
  if (size <= MAX_ANSWER_BYTES) return answer;
  const marker = `\n(answer truncated from ${size} bytes)`;
  return `${truncateUtf8(answer, MAX_ANSWER_BYTES - byteLength(marker))}${marker}`;
}

function sourcesMarker(omitted: number, truncatedFrom?: number): string {
  const truncated = truncatedFrom === undefined ? '' : `; sources truncated from ${truncatedFrom} bytes`;
  return `(${omitted} more sources omitted${truncated})`;
}

/**
 * The sources block appended to the answer, including its leading blank line, within MAX_SOURCES_BYTES. When the first
 * MAX_SOURCES entries do not fit, whole entries are kept in input order, skipping any that do not fit, until
 * MAX_SOURCES are kept.
 */
function boundSources(entries: string[]): string {
  const candidates = entries.slice(0, MAX_SOURCES);
  const full = ['Sources:', ...candidates.map((entry, i) => `${i + 1}. ${entry}`)].join('\n');
  const capped = entries.length - candidates.length;
  const fullBlock = capped === 0 ? `\n\n${full}` : `\n\n${full}\n${sourcesMarker(capped)}`;
  if (byteLength(fullBlock) <= MAX_SOURCES_BYTES) return fullBlock;

  const fullBytes = byteLength(full);
  const kept: string[] = [];
  let used = byteLength(`\n\nSources:\n${sourcesMarker(entries.length, fullBytes)}`);
  for (const entry of entries) {
    if (kept.length === MAX_SOURCES) break;
    const line = `${kept.length + 1}. ${entry}`;
    const size = byteLength(line) + 1;
    if (used + size > MAX_SOURCES_BYTES) continue;
    kept.push(line);
    used += size;
  }

  const marker = sourcesMarker(entries.length - kept.length, fullBytes);
  if (kept.length === 0) return `\n\n${marker}`;
  return `\n\n${['Sources:', ...kept, marker].join('\n')}`;
}

/**
 * The model-facing text: the cited answer, then numbered sources with the cited ones first. The answer, with its
 * marker, takes at most MAX_ANSWER_BYTES; the sources block, with its separator and marker, at most MAX_SOURCES_BYTES.
 */
export function formatResult(result: SearchResult): string {
  const cited = new Set(result.citations.map((c) => c.url));
  const entries = [...result.citations.map((c) => `${c.title} - ${c.url}`), ...result.sources.filter((url) => !cited.has(url))];
  const answer = boundAnswer(result.answer);
  if (entries.length === 0) return answer;
  return `${answer}${boundSources(entries)}`;
}

/** Keeps items, in order, whose shortened form exists and fits the JSON byte budget, up to MAX_DETAIL_ITEMS. */
function boundList<T>(items: T[], maxBytes: number, shorten: (item: T) => T | undefined): T[] {
  const kept: T[] = [];
  let used = 0;
  for (const item of items) {
    if (kept.length === MAX_DETAIL_ITEMS) break;
    const short = shorten(item);
    if (short === undefined) continue;
    const size = jsonBytes(short) + 1;
    if (used + size > maxBytes) continue;
    kept.push(short);
    used += size;
  }
  return kept;
}

/**
 * The result metadata kept in session state: at most MAX_DETAIL_ITEMS per list and at most MAX_DETAILS_BYTES as JSON.
 * Text is cut; URLs are never cut, and an entry whose URL is too long is dropped.
 */
export function toDetails(result: SearchResult, durationMs: number): Details {
  const text = (value: string) => truncateJson(value, MAX_DETAIL_TEXT_BYTES);
  const url = (value: string) => (jsonBytes(value) - 2 <= MAX_DETAIL_URL_BYTES ? value : undefined);
  const details: Details = { model: text(result.model), queries: [], sources: [], citations: [], usage: result.usage, durationMs };

  const remaining = MAX_DETAILS_BYTES - jsonBytes(details);
  const totalShares = DETAIL_LIST_SHARES.queries + DETAIL_LIST_SHARES.sources + DETAIL_LIST_SHARES.citations;
  const share = (key: keyof typeof DETAIL_LIST_SHARES) => Math.floor((remaining * DETAIL_LIST_SHARES[key]) / totalShares);

  details.queries = boundList(result.queries, share('queries'), text);
  details.sources = boundList(result.sources, share('sources'), url);
  details.citations = boundList(result.citations, share('citations'), (c) => {
    const kept = url(c.url);
    return kept === undefined ? undefined : { title: text(c.title), url: kept };
  });
  return details;
}
