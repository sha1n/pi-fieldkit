import { createHash } from 'node:crypto';
import { MAX_OUTPUT_BYTES } from './output.ts';

export const MAX_ACTIVITY_LINES = 3;

const ACTIVITY_LINE_BYTES = 1024;
const EXTENSION_ERROR_BYTES = 1024;
const EXTENSION_FIELD_BYTES = 256;
/** Extension errors kept; the newest win. */
const MAX_EXTENSION_ERRORS = 10;
/**
 * Completed messages a live transcript keeps, the newest; older ones stay in the child's session
 * file. Completed tool states are bounded by the same count.
 */
export const MAX_LIVE_MESSAGES = 100;
/**
 * Serialized bytes a live transcript keeps of its message history, tool states and the streaming
 * message, counted as the JSON of each retained object. Over the budget, completed tool states are
 * dropped first, then the oldest messages, then partial results and arguments of running tools, then
 * the oldest running tool states; dropped messages stay readable from the child's session file.
 */
export const MAX_LIVE_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
/** Serialized bytes kept of one tool's arguments, of its partial or final result, and of the streaming message. */
export const MAX_PAYLOAD_BYTES = 512 * 1024;
/**
 * Nesting depth of arrays and objects a record may have, the record itself being level 1. A deeper or cyclic record
 * is counted in `ignoredRecords` and none of its messages, arguments, results or usage is kept; its lifecycle fields,
 * such as a turn end, a stop reason, error text or a tool's end, still take effect.
 */
export const MAX_EVENT_DEPTH = 64;
/** Extension error text recorded for an error that is not a string. */
const NON_STRING_ERROR = '[non-string error]';
/** Running tool states kept; the oldest are dropped beyond it. */
const MAX_RUNNING_TOOLS = MAX_LIVE_MESSAGES;
/** Serialized bytes kept of the streaming message's usage. */
const STREAMING_USAGE_BYTES = 4096;
/** Text kept of the last assistant message and its error: enough for a result to show its own truncation. */
const LAST_TEXT_BYTES = 2 * MAX_OUTPUT_BYTES;

export type ContentBlock =
  | { type: 'text'; text: string; [key: string]: unknown }
  | { type: 'thinking'; thinking: string; [key: string]: unknown }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

/** A message as pi reports it in `message_start` / `message_end`; kept as the child sent it. */
export interface TranscriptMessage {
  role: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface StreamingMessage extends TranscriptMessage {
  role: 'assistant';
  content: ContentBlock[];
  usage?: unknown;
}

export interface ToolState {
  toolCallId: string;
  toolName: string;
  args: unknown;
  status: 'running' | 'done';
  partialResult?: unknown;
  result?: unknown;
  isError?: boolean;
  durationMs?: number;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

/**
 * `sum` plus `value`, where a `value` that is not a finite non-negative number counts as 0 and the result is capped
 * at `Number.MAX_SAFE_INTEGER`: child-reported usage can neither overflow nor go negative.
 */
export function addCount(sum: number, value: unknown): number {
  const count = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
  return Math.min(sum + count, Number.MAX_SAFE_INTEGER);
}

export type TranscriptStatus =
  | { kind: 'retrying'; attempt: number; maxAttempts: number; delayMs: number; errorMessage?: string }
  | { kind: 'compacting'; reason: string };

export interface ExtensionErrorRecord {
  extensionPath: string;
  event: string;
  error: string;
}

export interface Transcript {
  /** The newest completed messages, at most `MAX_LIVE_MESSAGES`. */
  readonly messages: TranscriptMessage[];
  /** Completed messages dropped from the head of `messages`; 0 while the whole history fits. */
  readonly omittedMessages: number;
  /** `messageFingerprint` of the first completed persisted message, kept after the message is dropped. */
  readonly firstMessageId: string | undefined;
  /** `messageFingerprint` of the newest dropped persisted message. */
  readonly lastOmittedId: string | undefined;
  readonly streaming: StreamingMessage | undefined;
  readonly tools: Map<string, ToolState>;
  readonly usage: UsageTotals;
  readonly turns: number;
  readonly toolCallCount: number;
  /**
   * Tokens in the child's context as of its last completed assistant message that reported usage: pi's own
   * estimate. Undefined before the first such message, and after a compaction until the next one.
   */
  readonly contextTokens: number | undefined;
  /**
   * Text of the message being streamed, or else of the last completed assistant message with
   * text, so a run that ends mid-message keeps what it streamed.
   */
  readonly lastAssistantText: string | undefined;
  readonly lastStopReason: string | undefined;
  readonly lastErrorMessage: string | undefined;
  /** The last activity lines, oldest first, at most `MAX_ACTIVITY_LINES`. */
  readonly activity: string[];
  readonly status: TranscriptStatus | undefined;
  readonly extensionErrors: ExtensionErrorRecord[];
  /** Records that were malformed, of an unknown type, or carried a payload that was not kept for its depth or JSON. */
  readonly ignoredRecords: number;
  readonly released: boolean;
  /** Reduces one record from the child's stdout. Never throws. */
  apply(record: unknown): void;
  /**
   * Drops message history, tool states and the stop reason and error message, keeping a summary bounded to the output
   * budget, or with `dropOutput` no text or activity either; later records are dropped.
   */
  release(dropOutput?: boolean): void;
}

/** pi-ai's `StopReason` values; any other stop reason is not kept. */
const STOP_REASONS: ReadonlySet<string> = new Set(['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred']);

const IGNORED_EVENTS = new Set([
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_start',
  'queue_update',
  'entry_appended',
  'session_info_changed',
  'thinking_level_changed',
]);

type Record_ = Record<string, unknown>;

function isObject(value: unknown): value is Record_ {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

const BLANK_RUN = /[^\S\n]*/y;

/** Whether `parts`, read from `parts[index]` at `from`, hold only whitespace up to the next line feed or their end. */
function blankToLineEnd(parts: readonly string[], index: number, from: number): boolean {
  for (let i = index; i < parts.length; i++, from = 0) {
    const part = parts[i];
    BLANK_RUN.lastIndex = from;
    BLANK_RUN.test(part);
    if (BLANK_RUN.lastIndex < part.length) return part[BLANK_RUN.lastIndex] === '\n';
  }
  return true;
}

/**
 * The first line of the concatenated `parts` without trailing whitespace, cut to `maxUnits` code
 * units. Reads at most `maxUnits` units of the line, then the whitespace that follows them; a cut
 * line keeps its trailing whitespace when more text follows it on the line.
 */
function firstLineOf(parts: readonly string[], maxUnits: number): string {
  let line = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const room = maxUnits - line.length;
    const window = part.length > room ? part.slice(0, room) : part;
    const feed = window.indexOf('\n');
    if (feed !== -1) return (line + window.slice(0, feed)).trimEnd();
    line += window;
    if (window.length < part.length) {
      // Only whitespace that ends the kept units can be trimmed, and only when the line has nothing else.
      const endsBlank = line !== '' && /\s/.test(line[line.length - 1]);
      return endsBlank && blankToLineEnd(parts, i, window.length) ? line.trimEnd() : line;
    }
  }
  return line.trimEnd();
}

/** The first part with text, from its first non-whitespace character. */
function firstNonBlank(parts: readonly string[]): string | undefined {
  for (const part of parts) {
    const start = part.search(/\S/);
    if (start !== -1) return part.slice(start);
  }
  return undefined;
}

/** The first `maxUnits` code units of `parts` joined by line feeds. */
function joinedHead(parts: readonly string[], maxUnits: number): string {
  let text = '';
  for (let i = 0; i < parts.length && text.length < maxUnits; i++) {
    if (i > 0) text += '\n';
    text += parts[i].slice(0, maxUnits - text.length);
  }
  return text;
}

const utf8 = new TextEncoder();
let scratch = new Uint8Array(0);

/** Longest prefix of whole code points within `maxBytes` of UTF-8, with lone surrogates replaced by U+FFFD. */
export function headBytes(text: string, maxBytes: number): string {
  // A UTF-16 code unit encodes to one to three bytes, so only the first `maxBytes` units can be kept.
  if (text.length * 3 <= maxBytes) return text.toWellFormed();
  const prefix = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  if (scratch.length < maxBytes) scratch = new Uint8Array(maxBytes);
  const { read } = utf8.encodeInto(prefix, scratch.subarray(0, maxBytes));
  return (read === text.length ? text : prefix.slice(0, read)).toWellFormed();
}

function boundOptional(text: string | undefined, maxBytes = MAX_OUTPUT_BYTES): string | undefined {
  return text === undefined ? undefined : headBytes(text, maxBytes);
}

/**
 * Whether `root` nests arrays and objects at most `maxDepth` levels deep and holds no cycle. Iterative, and an object
 * reached again is walked again only from a deeper level, so shared references cannot make the walk exponential.
 * A value whose properties cannot be read counts as too deep.
 */
function withinDepth(root: unknown, maxDepth: number): boolean {
  try {
    return walkWithinDepth(root, maxDepth);
  } catch {
    return false;
  }
}

function walkWithinDepth(root: unknown, maxDepth: number): boolean {
  const reached = new Map<object, number>();
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (typeof value !== 'object' || value === null) continue;
    if (depth > maxDepth) return false;
    const prior = reached.get(value);
    if (prior !== undefined && prior >= depth) continue;
    reached.set(value, depth);
    for (const child of Object.values(value)) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
    }
  }
  return true;
}

/** What `depthBounded` puts in place of a part nested deeper than `MAX_EVENT_DEPTH`. */
export const DEPTH_PLACEHOLDER = '[too deeply nested]';

/**
 * `value` when it nests arrays and objects at most `MAX_EVENT_DEPTH` levels, itself being level 1; otherwise a copy
 * whose deeper parts are `DEPTH_PLACEHOLDER`. Iterative, so it does not overflow on any depth. An object reached a
 * second time, which a value parsed from JSON never holds, is also replaced, so the copy stays linear in size; a
 * value whose properties cannot be read is replaced whole.
 */
export function depthBounded(value: unknown): unknown {
  if (withinDepth(value, MAX_EVENT_DEPTH)) return value;
  try {
    return depthCopy(value);
  } catch {
    return DEPTH_PLACEHOLDER;
  }
}

function depthCopy(value: unknown): unknown {
  const copied = new Set<object>();
  const cut = (part: unknown, depth: number): unknown => {
    if (typeof part !== 'object' || part === null) return part;
    if (depth > MAX_EVENT_DEPTH || copied.has(part)) return DEPTH_PLACEHOLDER;
    copied.add(part);
    return Array.isArray(part) ? [] : {};
  };
  const root = cut(value, 1);
  const stack: [object, object, number][] = typeof root === 'object' && root !== null ? [[value as object, root, 1]] : [];
  while (stack.length > 0) {
    const [source, target, depth] = stack.pop() as [object, object, number];
    for (const [key, child] of Object.entries(source)) {
      const copy = cut(child, depth + 1);
      // Defined rather than assigned, so a `__proto__` key stays an own property as JSON.parse makes it.
      Object.defineProperty(target, key, { value: copy, enumerable: true, writable: true, configurable: true });
      if (copy !== child && typeof copy === 'object' && copy !== null) stack.push([child as object, copy, depth + 1]);
    }
  }
  return root;
}

/** Charged for a value JSON cannot measure: over every budget, so it is never retained. */
const UNMEASURABLE_BYTES = MAX_LIVE_TRANSCRIPT_BYTES + 1;

/** Bytes of the value's JSON, `undefined` counting as nothing; undefined for a value JSON cannot measure. */
function jsonBytes(value: unknown): number | undefined {
  if (value === undefined) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '');
  } catch {
    return undefined;
  }
}

/** Bytes of the value's JSON; a value JSON cannot measure counts as over budget. */
function sizeOf(value: unknown): number {
  return jsonBytes(value) ?? UNMEASURABLE_BYTES;
}

/** Bytes of the message's JSON; a message JSON cannot measure counts as `MAX_LIVE_TRANSCRIPT_BYTES + 1`. */
export const messageBytes = (message: TranscriptMessage): number => sizeOf(message);

/**
 * The tool payload when its size, undefined for a withheld payload, fits `MAX_PAYLOAD_BYTES`; else its text blocks
 * cut to fit, without details.
 */
function boundPayload(value: unknown, size: number | undefined): unknown {
  if (size !== undefined && size <= MAX_PAYLOAD_BYTES) return value;
  if (!isObject(value) || !Array.isArray(value.content)) return undefined;
  // Charged as its JSON: `{"content":[...]}` around blocks of `{"type":"text","text":...}` separated by commas.
  let remaining = MAX_PAYLOAD_BYTES - FALLBACK_BYTES;
  const content: ContentBlock[] = [];
  for (const block of value.content) {
    if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
    const room = remaining - TEXT_BLOCK_BYTES - (content.length > 0 ? 1 : 0);
    const text = escapedHead(block.text, room);
    if (text === undefined) break;
    remaining = room - jsonStringBytes(text);
    content.push({ type: 'text', text });
  }
  return { content };
}

const FALLBACK_BYTES = Buffer.byteLength('{"content":[]}');
const TEXT_BLOCK_BYTES = Buffer.byteLength('{"type":"text","text":}');

function jsonStringBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text));
}

/** The longest head of `text` whose JSON string, quotes and escapes included, fits `maxBytes`; undefined if none does. */
function escapedHead(text: string, maxBytes: number): string | undefined {
  if (maxBytes < 2) return undefined;
  let bytes = 2;
  let end = 0;
  while (end < text.length) {
    const code = text.codePointAt(end) as number;
    const bytesWith = bytes + escapedBytes(code);
    if (bytesWith > maxBytes) break;
    bytes = bytesWith;
    end += code > 0xffff ? 2 : 1;
  }
  return text.slice(0, end).toWellFormed();
}

/**
 * Bytes a code point takes in `JSON.stringify` output, in UTF-8. A lone surrogate counts as the U+FFFD that
 * `toWellFormed` puts in its place.
 */
function escapedBytes(code: number): number {
  if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) return 2;
  if (code < 0x20) return 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code <= 0xffff) return 3;
  return 4;
}

/** Bytes the usage adds to the streaming message's JSON, with its key. */
function usageSize(bytes: number): number {
  return bytes === 0 ? 0 : bytes + '"usage":,'.length;
}

/** Roles pi persists as message entries; other messages are stored differently or not at all. */
const PERSISTED_ROLES = new Set(['system', 'user', 'assistant', 'toolResult']);

/** Whether pi persists the message as a message entry, so that it is found in the session file as it was streamed. */
export function isPersistedMessage(message: TranscriptMessage): boolean {
  return PERSISTED_ROLES.has(message.role);
}

/**
 * Identity of a message in both the child's event stream and its session file: its role,
 * timestamp, tool call id and content, hashed.
 */
export function messageFingerprint(message: TranscriptMessage): string {
  let identity: string;
  try {
    const content = Array.isArray(message.content)
      ? message.content.map((block) => (isObject(block) ? [block.type, block.text ?? block.thinking ?? block.id, block.name] : null))
      : message.content;
    identity = JSON.stringify([message.role, message.timestamp, message.toolCallId, content]) ?? '';
  } catch {
    // A message JSON cannot measure never matches a session file entry, which pi wrote as JSON.
    identity = '\u0000unmeasurable';
  }
  return createHash('sha256').update(identity).digest('base64');
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function textParts(message: Record_): string[] {
  const content = message.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string);
}

function messageText(message: Record_): string {
  return textParts(message).join('\n');
}

function toolActivityParts(toolName: string, args: unknown): string[] {
  const a: Record_ = isObject(args) ? args : {};
  const path = str(a.path) ?? str(a.file_path);
  switch (toolName) {
    case 'bash':
      return ['$ ', str(a.command) ?? ''];
    case 'read':
    case 'edit':
    case 'write':
      return path ? [toolName, ' ', path] : [toolName];
    case 'grep':
      return ['grep /', str(a.pattern) ?? '', '/ in ', path ?? '.'];
    case 'find':
      return ['find ', str(a.pattern) ?? '', ' in ', path ?? '.'];
    case 'ls':
      return ['ls ', path ?? '.'];
    default: {
      for (const value of Object.values(a)) {
        if (typeof value !== 'string') continue;
        const start = value.search(/\S/);
        if (start !== -1) return [toolName, ' ', value.slice(start)];
      }
      return [toolName];
    }
  }
}

/** One-line summary of a tool call in the style pi uses for its built-in tools. */
export function formatToolActivity(toolName: string, args: unknown): string {
  return firstLineOf(toolActivityParts(toolName, args), Infinity);
}

/** The context size a message's usage reports, as pi computes it. */
function contextTokensOf(usage: Record_): number {
  const total = addCount(0, usage.totalTokens);
  return total > 0 ? total : [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].reduce<number>(addCount, 0);
}

function emptyUsage(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

class TranscriptReducer implements Transcript {
  messages: TranscriptMessage[] = [];
  omittedMessages = 0;
  firstMessageId: string | undefined = undefined;
  lastOmittedId: string | undefined = undefined;
  /** Fingerprints of `messages`; undefined for messages pi does not persist. */
  private messageIds: (string | undefined)[] = [];
  streaming: StreamingMessage | undefined = undefined;
  tools = new Map<string, ToolState>();
  usage = emptyUsage();
  turns = 0;
  toolCallCount = 0;
  contextTokens: number | undefined = undefined;
  private completedText: string | undefined = undefined;
  lastStopReason: string | undefined = undefined;
  lastErrorMessage: string | undefined = undefined;
  activity: string[] = [];
  status: TranscriptStatus | undefined = undefined;
  extensionErrors: ExtensionErrorRecord[] = [];
  ignoredRecords = 0;
  released = false;
  private completedTools = 0;
  private messageSizes: number[] = [];
  private historyBytes = 0;
  private toolSizes = new Map<string, { meta: number; args: number; payload: number }>();
  private toolBytes = 0;
  private streamingBytes = 0;
  private usageBytes = 0;
  /** Whether the record being reduced nests deeper than `MAX_EVENT_DEPTH`, so none of its payloads is retained. */
  private overDeep = false;
  /** Whether the record being reduced is counted in `ignoredRecords`. */
  private recordIgnored = false;

  get lastAssistantText(): string | undefined {
    const streamed = this.streaming ? messageText(this.streaming) : '';
    return streamed.trim() !== '' ? streamed : this.completedText;
  }

  apply(record: unknown): void {
    if (this.released) return;
    if (!isObject(record) || typeof record.type !== 'string') {
      this.ignoredRecords++;
      return;
    }
    this.overDeep = !withinDepth(record, MAX_EVENT_DEPTH);
    this.recordIgnored = this.overDeep;
    try {
      this.reduce(record, record.type);
    } finally {
      if (this.recordIgnored) this.ignoredRecords++;
      this.overDeep = false;
    }
  }

  /**
   * Size of a payload the record carries, before it is retained; undefined, and the record counted as ignored, when
   * the record is too deep or the payload is not JSON. Such a payload is withheld while the record's scalar fields
   * still take effect.
   */
  private payloadSize(value: unknown): number | undefined {
    if (value === undefined) return 0;
    const bytes = this.overDeep ? undefined : jsonBytes(value);
    if (bytes === undefined) this.recordIgnored = true;
    return bytes;
  }

  private reduce(record: Record_, type: string): void {
    switch (type) {
      case 'message_start':
        return this.onMessageStart(record);
      case 'message_update':
        this.onMessageUpdate(record);
        return this.enforceBounds();
      case 'message_end':
        return this.onMessageEnd(record);
      case 'tool_execution_start':
        return this.onToolStart(record);
      case 'tool_execution_update':
        return this.onToolUpdate(record);
      case 'tool_execution_end':
        return this.onToolEnd(record);
      case 'turn_end':
        this.turns++;
        return;
      case 'auto_retry_start':
        this.status = {
          kind: 'retrying',
          attempt: num(record.attempt),
          maxAttempts: num(record.maxAttempts),
          delayMs: num(record.delayMs),
          errorMessage: boundOptional(str(record.errorMessage), EXTENSION_ERROR_BYTES),
        };
        return;
      case 'compaction_start':
        this.status = { kind: 'compacting', reason: headBytes(str(record.reason) ?? '', EXTENSION_FIELD_BYTES) };
        return;
      case 'compaction_end':
        // pi sends a result only for a compaction that completed; the old count then no longer describes the context.
        if (isObject(record.result) && record.aborted !== true) this.contextTokens = undefined;
        this.status = undefined;
        return;
      case 'auto_retry_end':
        this.status = undefined;
        return;
      case 'extension_error':
        this.extensionErrors.push({
          extensionPath: headBytes(str(record.extensionPath) ?? '', EXTENSION_FIELD_BYTES),
          event: headBytes(str(record.event) ?? '', EXTENSION_FIELD_BYTES),
          error: headBytes(str(record.error) ?? NON_STRING_ERROR, EXTENSION_ERROR_BYTES),
        });
        if (this.extensionErrors.length > MAX_EXTENSION_ERRORS) this.extensionErrors.shift();
        return;
      default:
        if (!IGNORED_EVENTS.has(type)) this.recordIgnored = true;
    }
  }

  release(dropOutput = false): void {
    this.completedText = dropOutput ? undefined : boundOptional(this.completedText);
    // The run reads the stop metadata before its transcript is released; its reason carries what it needs of them.
    this.lastStopReason = undefined;
    this.lastErrorMessage = undefined;
    if (dropOutput) this.activity = [];
    this.released = true;
    this.status = undefined;
    this.messages = [];
    this.streaming = undefined;
    this.tools.clear();
    this.completedTools = 0;
    this.messageSizes = [];
    this.messageIds = [];
    this.firstMessageId = undefined;
    this.lastOmittedId = undefined;
    this.historyBytes = 0;
    this.toolSizes.clear();
    this.toolBytes = 0;
    this.streamingBytes = 0;
    this.usageBytes = 0;
  }

  private onMessageStart(record: Record_): void {
    const message = record.message;
    if (!isObject(message) || message.role !== 'assistant') return;
    let streaming: StreamingMessage = { ...message, role: 'assistant', content: [] };
    if (this.payloadSize(message) === undefined) streaming = { role: 'assistant', content: [] };
    if (sizeOf(streaming.usage) > STREAMING_USAGE_BYTES) delete streaming.usage;
    if (sizeOf(streaming) > MAX_PAYLOAD_BYTES) streaming = { role: 'assistant', content: [] };
    this.streaming = streaming;
    this.streamingBytes = sizeOf(streaming);
    this.usageBytes = usageSize(sizeOf(streaming.usage));
    this.enforceBounds();
  }

  private setStreamingUsage(streaming: StreamingMessage, usage: unknown): void {
    const size = this.payloadSize(usage);
    if (size === undefined) return;
    const bytes = usageSize(size);
    if (bytes > STREAMING_USAGE_BYTES || this.streamingBytes - this.usageBytes + bytes > MAX_PAYLOAD_BYTES) return;
    streaming.usage = usage;
    this.streamingBytes += bytes - this.usageBytes;
    this.usageBytes = bytes;
  }

  /**
   * Sets a block of the streaming message, cutting its text so that the message fits
   * `MAX_PAYLOAD_BYTES`; keeps the previous block when the new one cannot fit.
   */
  private setStreamingBlock(streaming: StreamingMessage, index: number, block: ContentBlock): void {
    const content = streaming.content;
    const previous = content[index];
    content[index] = block;
    let total = sizeOf(streaming);
    while (total > MAX_PAYLOAD_BYTES) {
      const current = content[index] as Record_;
      const field = current.type === 'text' ? 'text' : current.type === 'thinking' ? 'thinking' : undefined;
      if (field !== undefined && typeof current[field] === 'string' && current[field] !== '') {
        // JSON escapes make the serialized text longer than its UTF-8, so the cut repeats until it fits.
        const text: string = current[field];
        const keep = Math.max(0, Buffer.byteLength(text) - (total - MAX_PAYLOAD_BYTES));
        content[index] = { ...current, [field]: headBytes(text, keep) } as ContentBlock;
      } else if (current.type === 'toolCall' && (current.partialJson !== undefined || sizeOf(current.arguments) > 2)) {
        content[index] = { type: 'toolCall', id: current.id, name: current.name, arguments: {} };
      } else {
        if (previous === undefined) content.length = index;
        else content[index] = previous;
        total = sizeOf(streaming);
        break;
      }
      total = sizeOf(streaming);
    }
    this.streamingBytes = total;
  }

  /** Appends a delta to a string field of a streaming block; dropped when it would exceed `MAX_PAYLOAD_BYTES`. */
  private appendDelta(streaming: StreamingMessage, index: number, field: string, base: ContentBlock, delta: unknown): void {
    const text = str(delta) ?? '';
    const current = base[field];
    if (typeof current !== 'string') return this.setStreamingBlock(streaming, index, { ...base, [field]: text });
    // A string's JSON escapes concatenate, so the delta's escaped length is what it adds.
    const bytes = sizeOf(text) - 2;
    if (this.streamingBytes + bytes > MAX_PAYLOAD_BYTES) return;
    streaming.content[index] = { ...base, [field]: current + text };
    this.streamingBytes += bytes;
  }

  private onMessageUpdate(record: Record_): void {
    const streaming = this.streaming;
    const event = record.assistantMessageEvent;
    if (!streaming || !isObject(event)) return;
    if ('usage' in record) this.setStreamingUsage(streaming, record.usage);
    const index = event.contentIndex;
    const content = streaming.content;
    // Indices beyond the next block would make the array sparse, and its JSON grow without bound.
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > content.length) return;
    const block: ContentBlock | undefined = content[index];
    switch (event.type) {
      case 'text_start':
        return this.setStreamingBlock(streaming, index, { type: 'text', text: '' });
      case 'text_delta':
        return this.appendDelta(streaming, index, 'text', block?.type === 'text' ? block : { type: 'text' }, event.delta);
      case 'text_end':
        return this.setStreamingBlock(streaming, index, {
          type: 'text',
          text: str(event.content) ?? str(block?.type === 'text' ? block.text : undefined) ?? '',
        });
      case 'thinking_start':
        return this.setStreamingBlock(streaming, index, { type: 'thinking', thinking: '' });
      case 'thinking_delta':
        return this.appendDelta(streaming, index, 'thinking', block?.type === 'thinking' ? block : { type: 'thinking' }, event.delta);
      case 'thinking_end':
        return this.setStreamingBlock(streaming, index, {
          type: 'thinking',
          thinking: str(event.content) ?? str(block?.type === 'thinking' ? block.thinking : undefined) ?? '',
        });
      case 'toolcall_start':
        return this.setStreamingBlock(streaming, index, {
          type: 'toolCall',
          id: str(event.id) ?? '',
          name: str(event.toolName) ?? '',
          arguments: {},
        });
      case 'toolcall_delta':
        if (block?.type === 'toolCall') this.appendDelta(streaming, index, 'partialJson', block, event.delta);
        return;
      case 'toolcall_end':
        if (isObject(event.toolCall) && this.payloadSize(event.toolCall) !== undefined) {
          this.setStreamingBlock(streaming, index, event.toolCall as ContentBlock);
        }
        return;
    }
  }

  private onMessageEnd(record: Record_): void {
    const message = record.message;
    if (!isObject(message) || typeof message.role !== 'string') return;
    const size = this.payloadSize(message);
    const id = isPersistedMessage(message as TranscriptMessage) ? messageFingerprint(message as TranscriptMessage) : undefined;
    this.firstMessageId ??= id;
    if (size === undefined) {
      this.omitMessage(id);
    } else {
      this.messages.push(message as TranscriptMessage);
      this.messageSizes.push(size);
      this.messageIds.push(id);
      this.historyBytes += size;
    }
    if (message.role === 'assistant') {
      this.streaming = undefined;
      this.streamingBytes = 0;
    }
    this.enforceBounds();
    if (message.role !== 'assistant') return;
    const stopReason = message.stopReason;
    this.lastStopReason = typeof stopReason === 'string' && STOP_REASONS.has(stopReason) ? stopReason : undefined;
    this.lastErrorMessage = boundOptional(str(message.errorMessage), LAST_TEXT_BYTES);
    const usage = message.usage;
    if (isObject(usage)) {
      this.usage.input = addCount(this.usage.input, usage.input);
      this.usage.output = addCount(this.usage.output, usage.output);
      this.usage.cacheRead = addCount(this.usage.cacheRead, usage.cacheRead);
      this.usage.cacheWrite = addCount(this.usage.cacheWrite, usage.cacheWrite);
      this.usage.cost = addCount(this.usage.cost, isObject(usage.cost) ? usage.cost.total : 0);
      const tokens = contextTokensOf(usage);
      // pi's context estimate skips aborted and failed messages, and those without tokens.
      if (tokens > 0 && message.stopReason !== 'aborted' && message.stopReason !== 'error') this.contextTokens = tokens;
    }
    const parts = textParts(message);
    const first = firstNonBlank(parts);
    if (!first) return;
    this.completedText = headBytes(joinedHead(parts, LAST_TEXT_BYTES), LAST_TEXT_BYTES);
    this.pushActivity(firstLineOf([first], ACTIVITY_LINE_BYTES));
  }

  private onToolStart(record: Record_): void {
    const id = str(record.toolCallId);
    if (id === undefined) return;
    const toolName = str(record.toolName) ?? '';
    const argsSize = this.payloadSize(record.args);
    const keep = argsSize !== undefined && argsSize <= MAX_PAYLOAD_BYTES;
    const args = keep ? record.args : undefined;
    this.removeTool(id);
    const tool: ToolState = { toolCallId: id, toolName, args, status: 'running' };
    this.tools.set(id, tool);
    this.toolSizes.set(id, { meta: 0, args: keep ? argsSize : 0, payload: 0 });
    this.toolBytes += keep ? argsSize : 0;
    this.updateToolMeta(tool);
    this.toolCallCount++;
    this.pushActivity(firstLineOf(toolActivityParts(toolName, record.args), ACTIVITY_LINE_BYTES));
    this.enforceBounds();
  }

  private onToolUpdate(record: Record_): void {
    const id = str(record.toolCallId) ?? '';
    const tool = this.tools.get(id);
    if (!tool || tool.status === 'done') return;
    tool.partialResult = boundPayload(record.partialResult, this.payloadSize(record.partialResult));
    this.setPayloadSize(id, sizeOf(tool.partialResult));
    this.enforceBounds();
  }

  /** Charges the tool state's JSON apart from its arguments and payloads, which are charged separately. */
  private updateToolMeta(tool: ToolState): void {
    const sizes = this.toolSizes.get(tool.toolCallId);
    if (!sizes) return;
    const meta = sizeOf({ ...tool, args: null, partialResult: null, result: null });
    this.toolBytes += meta - sizes.meta;
    sizes.meta = meta;
  }

  private setArgs(tool: ToolState, args: unknown, size: number): void {
    const sizes = this.toolSizes.get(tool.toolCallId);
    if (!sizes) return;
    tool.args = args;
    this.toolBytes += size - sizes.args;
    sizes.args = size;
  }

  private setPayloadSize(id: string, payload: number): void {
    const sizes = this.toolSizes.get(id);
    if (!sizes) return;
    this.toolBytes += payload - sizes.payload;
    sizes.payload = payload;
  }

  private removeTool(id: string): void {
    const tool = this.tools.get(id);
    if (!tool) return;
    if (tool.status === 'done') this.completedTools--;
    const sizes = this.toolSizes.get(id);
    if (sizes) this.toolBytes -= sizes.meta + sizes.args + sizes.payload;
    this.toolSizes.delete(id);
    this.tools.delete(id);
  }

  private liveBytes(): number {
    return this.historyBytes + this.toolBytes + this.streamingBytes;
  }

  private enforceBounds(): void {
    while (this.messages.length > MAX_LIVE_MESSAGES) this.dropOldestMessage();
    while (this.completedTools > MAX_LIVE_MESSAGES) this.dropOldestCompletedTool();
    while (this.tools.size - this.completedTools > MAX_RUNNING_TOOLS) this.dropOldestRunningTool();
    while (this.liveBytes() > MAX_LIVE_TRANSCRIPT_BYTES) {
      // A completed tool's result is also in its toolResult message, which the viewer falls back to.
      if (this.completedTools > 0) this.dropOldestCompletedTool();
      else if (this.messages.length > 0) this.dropOldestMessage();
      else if (!this.dropOldestPartialResult() && !this.dropOldestRunningArgs() && !this.dropOldestRunningTool()) return;
    }
  }

  private dropOldestRunningArgs(): boolean {
    for (const tool of this.tools.values()) {
      if (tool.status !== 'running' || tool.args === undefined) continue;
      this.setArgs(tool, undefined, 0);
      return true;
    }
    return false;
  }

  private dropOldestRunningTool(): boolean {
    for (const [id, tool] of this.tools) {
      if (tool.status !== 'running') continue;
      this.removeTool(id);
      return true;
    }
    return false;
  }

  private dropOldestMessage(): void {
    this.messages.shift();
    this.historyBytes -= this.messageSizes.shift() ?? 0;
    this.lastOmittedId = this.messageIds.shift() ?? this.lastOmittedId;
    this.omittedMessages++;
  }

  /**
   * Records a completed message as dropped without retaining it. The messages before it are dropped too, since the
   * viewer reads the dropped messages from the session file as one run ending at `lastOmittedId`.
   */
  private omitMessage(id: string | undefined): void {
    while (this.messages.length > 0) this.dropOldestMessage();
    this.omittedMessages++;
    this.lastOmittedId = id ?? this.lastOmittedId;
  }

  private dropOldestPartialResult(): boolean {
    for (const [id, tool] of this.tools) {
      if (tool.status !== 'running' || tool.partialResult === undefined) continue;
      tool.partialResult = undefined;
      this.setPayloadSize(id, 0);
      return true;
    }
    return false;
  }

  private onToolEnd(record: Record_): void {
    const tool = this.tools.get(str(record.toolCallId) ?? '');
    if (!tool) return;
    const id = tool.toolCallId;
    if (tool.status !== 'done') this.completedTools++;
    tool.status = 'done';
    tool.partialResult = undefined;
    tool.result = boundPayload(record.result, this.payloadSize(record.result));
    this.setPayloadSize(id, sizeOf(tool.result));
    tool.isError = record.isError === true;
    if (typeof record.durationMs === 'number') tool.durationMs = record.durationMs;
    this.updateToolMeta(tool);
    this.enforceBounds();
  }

  private dropOldestCompletedTool(): void {
    for (const [id, tool] of this.tools) {
      if (tool.status !== 'done') continue;
      this.removeTool(id);
      return;
    }
  }

  private pushActivity(line: string): void {
    this.activity.push(headBytes(line, ACTIVITY_LINE_BYTES));
    if (this.activity.length > MAX_ACTIVITY_LINES) this.activity.splice(0, this.activity.length - MAX_ACTIVITY_LINES);
  }
}

export function createTranscript(): Transcript {
  return new TranscriptReducer();
}
