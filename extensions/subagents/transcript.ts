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
  /** Records that were malformed or of an unknown type. */
  readonly ignoredRecords: number;
  readonly released: boolean;
  /** Reduces one record from the child's stdout. Never throws. */
  apply(record: unknown): void;
  /**
   * Drops message history and tool states, keeping a summary bounded to the output budget;
   * later records are dropped.
   */
  release(): void;
}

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

/** Bytes of the value's JSON; values that are not JSON count as nothing. */
function sizeOf(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? '');
  } catch {
    return 0;
  }
}

/** The tool payload when it fits `MAX_PAYLOAD_BYTES`; else its text blocks cut to fit, without details. */
function boundPayload(value: unknown): unknown {
  if (sizeOf(value) <= MAX_PAYLOAD_BYTES) return value;
  if (!isObject(value) || !Array.isArray(value.content)) return undefined;
  let remaining = MAX_PAYLOAD_BYTES;
  const content: ContentBlock[] = [];
  for (const block of value.content) {
    if (remaining <= 0 || !isObject(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
    const text = headBytes(block.text, remaining);
    remaining -= Buffer.byteLength(text);
    content.push({ type: 'text', text });
  }
  return { content };
}

/** Bytes the usage adds to the streaming message's JSON, with its key. */
function usageSize(usage: unknown): number {
  const bytes = sizeOf(usage);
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
  const content = Array.isArray(message.content)
    ? message.content.map((block) => (isObject(block) ? [block.type, block.text ?? block.thinking ?? block.id, block.name] : null))
    : message.content;
  const identity = JSON.stringify([message.role, message.timestamp, message.toolCallId, content]) ?? '';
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
    switch (record.type) {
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
          error: headBytes(str(record.error) ?? String(record.error), EXTENSION_ERROR_BYTES),
        });
        if (this.extensionErrors.length > MAX_EXTENSION_ERRORS) this.extensionErrors.shift();
        return;
      default:
        if (!IGNORED_EVENTS.has(record.type)) this.ignoredRecords++;
    }
  }

  release(): void {
    this.completedText = boundOptional(this.completedText);
    this.lastErrorMessage = boundOptional(this.lastErrorMessage);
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
    if (sizeOf(streaming.usage) > STREAMING_USAGE_BYTES) delete streaming.usage;
    if (sizeOf(streaming) > MAX_PAYLOAD_BYTES) streaming = { role: 'assistant', content: [] };
    this.streaming = streaming;
    this.streamingBytes = sizeOf(streaming);
    this.usageBytes = usageSize(streaming.usage);
    this.enforceBounds();
  }

  private setStreamingUsage(streaming: StreamingMessage, usage: unknown): void {
    const bytes = usageSize(usage);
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
        if (isObject(event.toolCall)) this.setStreamingBlock(streaming, index, event.toolCall as ContentBlock);
        return;
    }
  }

  private onMessageEnd(record: Record_): void {
    const message = record.message;
    if (!isObject(message) || typeof message.role !== 'string') return;
    const size = sizeOf(message);
    const id = isPersistedMessage(message as TranscriptMessage) ? messageFingerprint(message as TranscriptMessage) : undefined;
    this.firstMessageId ??= id;
    this.messages.push(message as TranscriptMessage);
    this.messageSizes.push(size);
    this.messageIds.push(id);
    this.historyBytes += size;
    if (message.role === 'assistant') {
      this.streaming = undefined;
      this.streamingBytes = 0;
    }
    this.enforceBounds();
    if (message.role !== 'assistant') return;
    this.lastStopReason = str(message.stopReason);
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
    const argsSize = sizeOf(record.args);
    const args = argsSize <= MAX_PAYLOAD_BYTES ? record.args : undefined;
    this.removeTool(id);
    const tool: ToolState = { toolCallId: id, toolName, args, status: 'running' };
    this.tools.set(id, tool);
    this.toolSizes.set(id, { meta: 0, args: args === undefined ? 0 : argsSize, payload: 0 });
    this.toolBytes += args === undefined ? 0 : argsSize;
    this.updateToolMeta(tool);
    this.toolCallCount++;
    this.pushActivity(firstLineOf(toolActivityParts(toolName, record.args), ACTIVITY_LINE_BYTES));
    this.enforceBounds();
  }

  private onToolUpdate(record: Record_): void {
    const id = str(record.toolCallId) ?? '';
    const tool = this.tools.get(id);
    if (!tool || tool.status === 'done') return;
    tool.partialResult = boundPayload(record.partialResult);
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
    tool.result = boundPayload(record.result);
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
