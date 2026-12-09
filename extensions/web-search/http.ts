import { Redactor, TURN_OFF_HINT, WebSearchError } from './errors.ts';
import type { NormalizedRequest, SearchResult } from './request.ts';

export type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * `result` with the credential redacted from every string. The answer is redacted whole because a route assembles it
 * from many decoded deltas, and a credential split across two of them is only whole here.
 */
export function redactResult(result: SearchResult, redactor: Redactor): SearchResult {
  const clean = (text: string) => redactor.text(text);
  return {
    ...result,
    answer: clean(result.answer),
    citations: result.citations.map((c) => ({ title: clean(c.title), url: clean(c.url) })),
    sources: result.sources.map(clean),
    queries: result.queries.map(clean),
    model: clean(result.model),
  };
}

const MAX_EVENT_BYTES = 1024 * 1024;
/** The most bytes read from one response stream; a longer stream fails the search. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const LF = 0x0a;
const CR = 0x0d;

/** The search deadline: the caller's cancellation combined with `webSearch.timeoutSeconds`, started at construction. */
export class Deadline {
  readonly signal: AbortSignal;
  private readonly timeout: AbortSignal;
  private readonly timeoutSeconds: number;
  private readonly caller?: AbortSignal;

  constructor(timeoutSeconds: number, caller?: AbortSignal) {
    this.timeoutSeconds = timeoutSeconds;
    this.caller = caller;
    // AbortSignal.timeout takes a whole number of milliseconds; a fraction would throw a RangeError.
    this.timeout = AbortSignal.timeout(Math.max(1, Math.ceil(timeoutSeconds * 1000)));
    this.signal = caller ? AbortSignal.any([caller, this.timeout]) : this.timeout;
  }

  /** The `aborted` or `timeout` error once the search must stop, else undefined. `remedy` follows the timeout. */
  stopped(remedy = 'Raise webSearch.timeoutSeconds.'): WebSearchError | undefined {
    if (this.caller?.aborted) return new WebSearchError('aborted', 'The search was cancelled.');
    if (this.timeout.aborted) return new WebSearchError('timeout', `No answer within ${this.timeoutSeconds}s. ${remedy}`);
    return undefined;
  }

  /** Settles with `run()`, or rejects with {@link stopped} as soon as the deadline passes or the caller cancels. */
  until<T>(run: () => Promise<T>, remedy?: string): Promise<T> {
    return untilStopped(run, this.signal, () => this.stopped(remedy));
  }
}

export interface ApiError {
  code?: string;
  param?: string;
  /**
   * The decoded message field of a JSON error body, for classification; it enters an error message only through
   * {@link httpErrorDetail}. Undefined when the body is not complete JSON or has no recognized message field, as
   * undecoded wire text never reaches an error message.
   */
  message?: string;
  /** The parsed JSON error body, for provider-specific classification; undefined when it is not JSON. */
  body?: unknown;
}

/** Starts cancelling the body without waiting for its source, then frees the stream for other readers. */
function release(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  void reader.cancel().catch(() => undefined);
  reader.releaseLock();
}

/**
 * Reads at most `limit` bytes of `body`, then releases it. Read failures are dropped because the error body is
 * best-effort detail, except when `signal` aborted, which the caller must classify instead.
 */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  if (!body) return { text: '', truncated: false };
  const reader = body.getReader();
  // A stalled body would otherwise keep the search waiting past its deadline; cancelling settles the pending read.
  const onAbort = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  // A copy, not views of the chunks: a view would keep a chunk's whole backing buffer, of any size, reachable.
  const bytes = new Uint8Array(limit);
  let size = 0;
  try {
    while (size < limit && !signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, limit - size);
      bytes.set(chunk, size);
      size += chunk.length;
    }
  } catch (error) {
    if (signal.aborted) throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    release(reader);
  }
  if (signal.aborted) throw signal.reason;
  const text = new TextDecoder().decode(bytes.subarray(0, size));
  return { text, truncated: size >= limit };
}

/** The error a non-2xx `response` reports; a body cut at the cap or not JSON yields no message. */
export async function readApiError(response: Response, signal: AbortSignal): Promise<ApiError> {
  const { text, truncated } = await readCapped(response.body, MAX_ERROR_BODY_BYTES, signal);
  if (truncated) return {};
  try {
    const body: unknown = JSON.parse(text);
    const parsed = isRecord(body) ? body : {};
    const error = isRecord(parsed.error) ? parsed.error : {};
    const message =
      (typeof error.message === 'string' && error.message) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      (typeof parsed.detail === 'string' && parsed.detail) ||
      undefined;
    return {
      code: typeof error.code === 'string' ? error.code : undefined,
      param: typeof error.param === 'string' ? error.param : undefined,
      message,
      body,
    };
  } catch {
    return {};
  }
}

/** `HTTP <status>` and the decoded, redacted message of `error`, or fixed text when it has none. */
export function httpErrorDetail(status: number, error: ApiError, redactor: Redactor): string {
  return error.message ? `HTTP ${status}: ${redactor.detail(error.message)}` : `HTTP ${status}, no readable error message`;
}

function parseEvent(block: string): Record<string, unknown> | undefined {
  const data = block
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
    .join('\n');
  if (!data) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(data);
  } catch {
    throw new WebSearchError('contract', 'The response stream has a malformed event.');
  }
  if (!isRecord(event)) throw new WebSearchError('contract', 'The response stream has an event that is not a JSON object.');
  return event;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wrongShape(what: string, expected: string): WebSearchError {
  return new WebSearchError('contract', `The response stream has ${what} that is not ${expected}.`);
}

/** `value` as an object; absent (`undefined`) is allowed only when `optional`. Any other shape is a `contract` error. */
export function recordField(value: unknown, what: string, optional: true): Record<string, unknown> | undefined;
export function recordField(value: unknown, what: string, optional?: false): Record<string, unknown>;
export function recordField(value: unknown, what: string, optional = false): Record<string, unknown> | undefined {
  if (value === undefined && optional) return undefined;
  if (!isRecord(value)) throw wrongShape(what, 'an object');
  return value;
}

/** `value` as an array, `[]` when absent. Any other shape is a `contract` error. */
export function arrayField(value: unknown, what: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw wrongShape(what, 'an array');
  return value;
}

function responseTooLarge(): WebSearchError {
  return new WebSearchError(
    'contract',
    `The response stream is larger than ${MAX_RESPONSE_BYTES / (1024 * 1024)} MiB (${MAX_RESPONSE_BYTES} bytes).`,
  );
}

const LOOPBACK_IPV4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** `hostname` is the parsed WHATWG hostname, so `LOCALHOST`, `127.1` and expanded IPv6 forms arrive canonical. */
function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || LOOPBACK_IPV4.test(hostname);
}

/**
 * Parses `baseUrl`, or throws a `config` error unless it is an `https:` URL, or an `http:` URL of a loopback host, so an
 * API key or token never travels in clear text off the machine, and unless it is free of userinfo, query and fragment.
 * Undefined means the provider default; an empty string is a supplied URL and fails.
 */
export function parseBaseUrl(provider: string, baseUrl: string | undefined): URL | undefined {
  if (baseUrl === undefined) return undefined;
  let url: URL | undefined;
  try {
    url = new URL(baseUrl);
  } catch {
    url = undefined;
  }
  if (url && (url.username || url.password)) {
    // The URL itself stays out of the message: the userinfo may be a credential.
    throw new WebSearchError('config', `The ${provider} baseUrl must not carry a user name or password.`);
  }
  // The raw text is checked because the parser reports a bare trailing '?' or '#' as an empty search or hash.
  if (url && (baseUrl.includes('?') || baseUrl.includes('#'))) {
    throw new WebSearchError('config', `The ${provider} baseUrl must not carry a query or a fragment.`);
  }
  if (url?.protocol === 'https:' || (url?.protocol === 'http:' && isLoopback(url.hostname))) return url;
  // The URL itself stays out of the message: it may carry userinfo.
  throw new WebSearchError('config', `The ${provider} baseUrl must be an https: URL, or an http: URL of localhost, 127.0.0.0/8 or [::1].`);
}

/** The path of a parsed base URL without trailing slashes; a bare origin gives an empty path. */
export function basePath(base: URL): string {
  return base.pathname.replace(/\/+$/, '');
}

/**
 * The URL of `pathname` and `search` on the origin of `base`. The parts are set on a URL of that origin rather than
 * joined as text, so no base path can move the request to another host.
 */
export function endpoint(base: URL, pathname: string, search = ''): string {
  const url = new URL(base.origin);
  url.pathname = pathname;
  url.search = search;
  if (url.origin !== base.origin) throw new WebSearchError('config', 'The baseUrl gives an endpoint on another origin.');
  return url.href;
}

function eventTooLarge(): WebSearchError {
  return new WebSearchError('contract', `The response stream has an event larger than 1 MiB (${MAX_EVENT_BYTES} bytes).`);
}

export interface SseScanStats {
  /** Bytes the delimiter scan examined. */
  scannedBytes: number;
}

function concat(parts: Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1) return parts[0].subarray(0, length);
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined.subarray(0, length);
}

/**
 * Splits an SSE byte stream into events at blank lines (LF or CRLF) and yields each event as soon as it is complete.
 * Each byte is scanned once, in place; only the bytes of the current event are buffered, capped at
 * {@link MAX_EVENT_BYTES}, and the stream as a whole at {@link MAX_RESPONSE_BYTES}. Releases the body when the consumer
 * stops early or a failure is thrown. Events are parsed unaltered.
 */
export async function* sseEvents(
  body: ReadableStream<Uint8Array>,
  stats?: SseScanStats,
  signal?: AbortSignal,
): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  // A body that ignores the request signal would otherwise stall the search past its deadline.
  const onAbort = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener('abort', onAbort, { once: true });
  // The current event: earlier chunk tails plus, while scanning, the current chunk from `segmentStart`.
  let parts: Uint8Array[] = [];
  let blockBytes = 0;
  let contentBytes = 0;
  let lineBytes = 0;
  let lastWasCR = false;
  let totalBytes = 0;

  const takeBlock = (): string => {
    const text = decoder.decode(concat(parts, contentBytes));
    parts = [];
    blockBytes = 0;
    contentBytes = 0;
    return text;
  };

  try {
    while (true) {
      // An abort before the listener was attached never fires it.
      if (signal?.aborted) throw signal.reason;
      const { done, value: chunk } = await reader.read();
      if (signal?.aborted) throw signal.reason;
      if (done) break;
      let segmentStart = 0;
      let scanned = 0;
      for (let i = 0; i < chunk.length; i++) {
        // Counted per byte processed, so bytes after the terminal event in the same chunk never count.
        if (++totalBytes > MAX_RESPONSE_BYTES) throw responseTooLarge();
        const byte = chunk[i];
        blockBytes++;
        if (byte !== LF) {
          lineBytes++;
          lastWasCR = byte === CR;
          // At most "\r\n\r" of a pending delimiter trails the content of an unfinished event.
          if (blockBytes > MAX_EVENT_BYTES + 3) throw eventTooLarge();
          continue;
        }
        const lineContent = lineBytes - (lastWasCR ? 1 : 0);
        const lineEnd = blockBytes - 1 - (lastWasCR ? 1 : 0);
        lineBytes = 0;
        lastWasCR = false;
        if (lineContent > 0) {
          contentBytes = lineEnd;
          continue;
        }
        if (contentBytes > MAX_EVENT_BYTES) throw eventTooLarge();
        if (contentBytes === 0) {
          parts = [];
          blockBytes = 0;
          segmentStart = i + 1;
          continue;
        }
        parts.push(chunk.subarray(segmentStart, i + 1));
        segmentStart = i + 1;
        const event = parseEvent(takeBlock());
        if (stats) stats.scannedBytes += i + 1 - scanned;
        scanned = i + 1;
        if (event) yield event;
      }
      if (stats) stats.scannedBytes += chunk.length - scanned;
      if (segmentStart < chunk.length) parts.push(chunk.slice(segmentStart));
    }
    const end = lineBytes > 0 ? blockBytes : contentBytes;
    if (end > MAX_EVENT_BYTES) throw eventTooLarge();
    contentBytes = end;
    const event = parseEvent(takeBlock());
    if (event) yield event;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    release(reader);
  }
}

/**
 * Settles with `run()`, or rejects with `stopped()` as soon as `signal` aborts. `run` is not started when the signal
 * has already aborted; when it settles after an abort, its outcome is observed and dropped.
 */
function untilStopped<T>(run: () => Promise<T>, signal: AbortSignal, stopped: () => WebSearchError | undefined): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(stopped());
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const USE_OPENAI_HINT = 'Set webSearch.provider to "openai" in settings.json to search through OpenAI instead.';

function nativeContractRemedy(provider: string): string {
  return `${provider} no longer behaves as WebSearch expects. ${USE_OPENAI_HINT} ${TURN_OFF_HINT}`;
}

/**
 * Maps a native route's non-2xx response to a {@link WebSearchError} that names `provider`. `keyRejected` lets a
 * provider report an invalid API key on a status other than 401/403 as `auth`.
 */
export function nativeHttpError(
  provider: string,
  status: number,
  error: ApiError,
  redactor: Redactor,
  keyRejected?: (status: number, error: ApiError) => boolean,
): WebSearchError {
  const detail = httpErrorDetail(status, error, redactor);
  if (status === 401 || status === 403 || keyRejected?.(status, error)) {
    return new WebSearchError('auth', `${provider} rejected the API key (${detail}).`, USE_OPENAI_HINT);
  }
  if (status === 404) {
    return new WebSearchError('config', `${provider} has no such model or endpoint (${detail}).`, USE_OPENAI_HINT);
  }
  if (status === 400 || status === 422) return new WebSearchError('upstream', `${provider} rejected the request (${detail}).`);
  if (status === 429) return new WebSearchError('quota', `${provider} rate limit or quota is reached (${detail}).`);
  if (status >= 500) return new WebSearchError('unavailable', `${provider} is unavailable; retry later (${detail}).`);
  return new WebSearchError('contract', `${provider} rejected the request (${detail}).`, nativeContractRemedy(provider));
}

/** What a native route client receives from the dispatcher. */
export interface NativeSearchOptions {
  /** The session model id; it answers the search. */
  modelId: string;
  /** The session provider's API key (never an OAuth token). */
  apiKey: string;
  /** The validated `auth.baseUrl ?? model.baseUrl` of the route snapshot; undefined means the provider default. */
  baseUrl?: URL;
  fetch: Fetch;
  /** Started before the credential lookup; its signal carries cancellation and the timeout. */
  deadline: Deadline;
}

/**
 * A native route client. `req` is already validated. It builds the provider request and runs it through
 * {@link postNative}, so every failure is a {@link WebSearchError} naming the provider.
 */
export type NativeSearch = (req: NormalizedRequest, options: NativeSearchOptions) => Promise<SearchResult>;

export interface NativeCall {
  /** Display name used in every error message, e.g. `xAI`. */
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  /** The credential the request sends; it is redacted from the result and from every error detail. */
  credential: string;
  fetch: Fetch;
  deadline: Deadline;
  /** True when a non-2xx response outside 401/403 means the provider rejected the API key. */
  keyRejected?(status: number, error: ApiError): boolean;
  /**
   * Parses the events of the 2xx response stream. A {@link WebSearchError} it throws is re-issued naming the provider
   * and, for `contract`, with the native remedy. Remote text it puts in an error passes through `redactor.detail`.
   */
  parse(events: AsyncIterable<Record<string, unknown>>, redactor: Redactor): Promise<SearchResult>;
}

function attributed(error: WebSearchError, provider: string): WebSearchError {
  const remedy = error.kind === 'contract' ? nativeContractRemedy(provider) : undefined;
  return new WebSearchError(error.kind, `${provider}: ${error.detail}`, remedy);
}

/** Transport error codes and names a fetch rejection may carry that are safe to name in an error message. */
const KNOWN_TRANSPORT_ERRORS: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPROTO',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UND_ERR_ABORTED',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_DESTROYED',
  'UND_ERR_HEADERS_OVERFLOW',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_INFO',
  'UND_ERR_INVALID_ARG',
  'UND_ERR_NOT_SUPPORTED',
  'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_RES_EXCEEDED_MAX_SIZE',
  'UND_ERR_SOCKET',
  'AbortError',
  'TimeoutError',
  'TypeError',
]);

function knownName(value: unknown): string | undefined {
  return typeof value === 'string' && KNOWN_TRANSPORT_ERRORS.has(value) ? value : undefined;
}

/**
 * A fixed description of a fetch rejection. Only a code or name from a fixed list is named; the exception message,
 * the cause and any other code stay out: they may quote a request header, and with it the credential. A listed code
 * that contains `credential` is not named either.
 */
export function transportFailure(provider: string, error: unknown, credential: string): string {
  const cause = error instanceof Error && isRecord(error.cause) ? error.cause : undefined;
  const known =
    knownName(isRecord(error) ? error.code : undefined) ??
    knownName(cause?.code) ??
    (error instanceof Error ? knownName(error.name) : undefined);
  const reason = known && !(credential && known.includes(credential)) ? known : 'unknown error';
  return `Could not reach ${provider}: the request failed (${reason}).`;
}

/**
 * POSTs a native search and parses its stream, mapping HTTP, network, deadline and cancellation failures. Redirects
 * are refused and reported as `unavailable`.
 */
export async function postNative(call: NativeCall): Promise<SearchResult> {
  const { provider, deadline } = call;
  const signal = deadline.signal;
  const redactor = new Redactor(call.credential);
  try {
    const response = await call.fetch(call.url, {
      method: 'POST',
      headers: call.headers,
      body: JSON.stringify(call.body),
      // The API key header must never reach another origin.
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      throw nativeHttpError(provider, response.status, await readApiError(response, signal), redactor, call.keyRejected);
    }
    if (!response.body) {
      throw new WebSearchError('contract', `${provider} returned a response without a body.`, nativeContractRemedy(provider));
    }
    try {
      return redactResult(await call.parse(sseEvents(response.body, undefined, signal), redactor), redactor);
    } catch (error) {
      throw error instanceof WebSearchError && !deadline.stopped() ? attributed(error, provider) : error;
    }
  } catch (error) {
    const cancelled = deadline.stopped();
    if (cancelled) throw cancelled;
    if (error instanceof WebSearchError) throw error;
    throw new WebSearchError('unavailable', transportFailure(provider, error, call.credential));
  }
}
