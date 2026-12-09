import { stat } from 'node:fs/promises';
import {
  AssistantMessageComponent,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getMarkdownTheme,
  ToolExecutionComponent,
  UserMessageComponent,
  type KeybindingsManager,
  type Theme,
} from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { readExamined } from '../../../lib/bounded-read.ts';
import { sessionBranch } from '../../../lib/session-branch.ts';
import { INVALID_ENTRY_TREE, MAX_TRANSCRIPT_FILE_BYTES, resolveSessionFile, type SessionFileGuard } from '../session-file.ts';
import type { Registry, RunView } from '../registry.ts';
import {
  depthBounded,
  isPersistedMessage,
  messageBytes,
  messageFingerprint,
  type Transcript,
  type TranscriptMessage,
} from '../transcript.ts';
import { stripAnsi, stripDisallowedHyperlinks, stripHyperlinks } from '../../../lib/terminal.ts';
import { compactCount, displayText, singleLine, stripControlCharsByLine } from './format.ts';
import { isActive, runElapsed } from './rows.ts';

export const VIEWER_OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: { width: '100%', maxHeight: '100%', anchor: 'top-left' },
} as const;

export const VIEWER_FOOTER = '↑↓ PgUp PgDn scroll · End follow · ←/→ other agents · o expand tools · x stop · esc back';

/** Header and separator above the transcript, separator and key help below it. */
const CHROME_LINES = 4;

type ViewerTheme = Pick<Theme, 'fg' | 'bold'>;

// ---------------------------------------------------------------------------
// Scroll state

export interface ScrollState {
  /** Index of the first visible content line. */
  top: number;
  /** Keep the end of the transcript in view as it grows. */
  follow: boolean;
}

export interface ScrollMetrics {
  contentLines: number;
  viewportLines: number;
}

export type ScrollAction = 'up' | 'down' | 'pageUp' | 'pageDown' | 'end';

export function initialScroll(): ScrollState {
  return { top: 0, follow: true };
}

const maxTop = (metrics: ScrollMetrics) => Math.max(0, metrics.contentLines - metrics.viewportLines);
const clampTop = (top: number, metrics: ScrollMetrics) => Math.min(Math.max(0, top), maxTop(metrics));

/** Places the view for the current content and viewport sizes. */
export function settleScroll(state: ScrollState, metrics: ScrollMetrics): ScrollState {
  if (state.follow) return { top: maxTop(metrics), follow: true };
  return { top: clampTop(state.top, metrics), follow: false };
}

export function scrollViewer(state: ScrollState, action: ScrollAction, metrics: ScrollMetrics): ScrollState {
  const top = settleScroll(state, metrics).top;
  const page = Math.max(1, metrics.viewportLines);
  switch (action) {
    case 'up':
      return { top: clampTop(top - 1, metrics), follow: false };
    case 'down':
      return { top: clampTop(top + 1, metrics), follow: false };
    case 'pageUp':
      return { top: clampTop(top - page, metrics), follow: false };
    case 'pageDown':
      return { top: clampTop(top + page, metrics), follow: false };
    case 'end':
      return { top: maxTop(metrics), follow: true };
  }
}

// ---------------------------------------------------------------------------
// Header, footer, keys, navigation

/** `explore · Find auth code · running · claude-haiku-5-5 · 12 tools · ↑31k ↓2k · 48s` */
export function viewerHeader(run: RunView, options: { now: number; width: number; theme: ViewerTheme }): string {
  const { theme } = options;
  const tools = run.transcript.toolCallCount;
  const type = theme.fg('accent', theme.bold(singleLine(run.type)));
  const parts: string[] = [run.state];
  if (run.displayModel) parts.push(singleLine(run.displayModel));
  parts.push(`${tools} tool${tools === 1 ? '' : 's'}`);
  parts.push(`↑${compactCount(run.usage.input)} ↓${compactCount(run.usage.output)}`);
  const elapsed = runElapsed(run, options.now);
  if (elapsed !== undefined) parts.push(elapsed);
  const separator = theme.fg('dim', ' · ');
  const head = ` ${type}${separator}`;
  const tail = `${separator}${parts.join(separator)}`;
  const description = truncateToWidth(singleLine(run.description), Math.max(0, options.width - visibleWidth(head) - visibleWidth(tail)));
  return truncateToWidth(head + description + tail, options.width);
}

export function viewerFooter(options: { width: number; theme: ViewerTheme }): string {
  return truncateToWidth(options.theme.fg('dim', ` ${VIEWER_FOOTER}`), options.width);
}

export type ViewerKeyAction = ScrollAction | 'previous' | 'next' | 'toggleTools' | 'stop' | 'close';

export function viewerKeyAction(data: string, keybindings: Pick<KeybindingsManager, 'matches'>): ViewerKeyAction | undefined {
  if (keybindings.matches(data, 'tui.select.up')) return 'up';
  if (keybindings.matches(data, 'tui.select.down')) return 'down';
  if (keybindings.matches(data, 'tui.select.pageUp')) return 'pageUp';
  if (keybindings.matches(data, 'tui.select.pageDown')) return 'pageDown';
  if (keybindings.matches(data, 'tui.select.cancel')) return 'close';
  if (matchesKey(data, 'end')) return 'end';
  if (matchesKey(data, 'left')) return 'previous';
  if (matchesKey(data, 'right')) return 'next';
  if (data === 'o') return 'toggleTools';
  if (data === 'x') return 'stop';
  return undefined;
}

/** The id of the run before (-1) or after (1) the given one in registry order; unchanged at the ends. */
export function adjacentRunId(runs: readonly RunView[], agentId: string, delta: -1 | 1): string {
  const index = runs.findIndex((run) => run.agentId === agentId);
  if (index < 0) return agentId;
  return runs[Math.min(Math.max(index + delta, 0), runs.length - 1)]!.agentId;
}

// ---------------------------------------------------------------------------
// Tool definitions and session files

type ToolDefinitionFactory = (cwd: string) => unknown;

const BUILTIN_TOOL_DEFINITIONS: Record<string, ToolDefinitionFactory> = {
  read: createReadToolDefinition,
  bash: createBashToolDefinition,
  edit: createEditToolDefinition,
  write: createWriteToolDefinition,
  grep: createGrepToolDefinition,
  find: createFindToolDefinition,
  ls: createLsToolDefinition,
};

/** pi's definition of a built-in tool; undefined for other tools, whose renderers live in their extension (K7). */
export function toolDefinitionFor(toolName: string, cwd: string): unknown {
  return Object.hasOwn(BUILTIN_TOOL_DEFINITIONS, toolName) ? BUILTIN_TOOL_DEFINITIONS[toolName]!(cwd) : undefined;
}

/** pi's session-file readers, injected so the viewer is testable without pi. */
export interface SessionReader {
  parseSessionEntries(content: string): unknown[];
  buildSessionContext(entries: never[]): { messages: unknown[] };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Characters of a session file parsed between two yields to the event loop; a chunk ends at a line end. */
const PARSE_CHUNK_CHARS = 256 * 1024;

/**
 * The longest session-file line that is parsed, so that no single parse holds the event loop for
 * long. A longer entry is not shown: it keeps its place in the session tree, and the viewer reports it.
 */
export const MAX_SESSION_LINE_CHARS = 8 * 1024 * 1024;

export { MAX_TRANSCRIPT_FILE_BYTES };

function byteLimit(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  return bytes % 1024 === 0 ? `${bytes / 1024} KiB` : `${bytes} bytes`;
}

/**
 * The text of a session file: a regular file of at most `maxBytes`, as the path comes from a session file or a child.
 * With `sessionDir`, the file is opened at its real path once `resolveSessionFile` accepted it, without following links.
 * Returns the text and the number of bytes read.
 */
async function readSessionFile(
  file: string,
  maxBytes: number,
  sessionDir: string | undefined,
  signal: AbortSignal | undefined,
  guard: SessionFileGuard | undefined,
): Promise<{ content: string; bytes: number }> {
  // Decided before any open: opening a FIFO or a device can block or have effects.
  const resolved =
    sessionDir === undefined
      ? { path: file, stats: await stat(file, { bigint: true }) }
      : await resolveSessionFile(sessionDir, file, guard && ((path) => guard.claimedByAnother(path)));
  signal?.throwIfAborted();
  guard?.check(resolved);
  const { path, stats: info } = resolved;
  if (!info.isFile()) throw new Error('the session file is not a regular file');
  const followLinks = sessionDir === undefined;
  let bytes = 0;
  const onRead = (read: number) => (bytes = read);
  const content = info.size > BigInt(maxBytes) ? undefined : await readExamined(path, info, maxBytes, followLinks, signal, onRead);
  if (content === undefined) throw new Error(`the session file is larger than the ${byteLimit(maxBytes)} the viewer loads`);
  return { content, bytes };
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The start of an entry as pi writes it, `JSON.stringify` of an object whose first keys are these. */
const ENTRY_HEAD = /^\{"type":"[^"\\]*","id":("(?:[^"\\]|\\.)*"),"parentId":(null|"(?:[^"\\]|\\.)*")/;

/**
 * An entry in place of one too long to parse: a plain custom entry, which pi's projection leaves out
 * of the messages, with the original's id and parent so that the entries after it stay on the branch.
 * None for a line that does not start like an entry.
 */
function oversizedEntry(content: string, start: number): unknown[] {
  const head = ENTRY_HEAD.exec(content.slice(start, start + 1024));
  if (!head) return [];
  try {
    return [{ type: 'custom', customType: 'subagents-oversized-entry', id: JSON.parse(head[1]!), parentId: JSON.parse(head[2]!) }];
  } catch {
    // pi skips a malformed line.
    return [];
  }
}

/**
 * Reads a child session file and returns the messages of its current branch as pi projects them;
 * `uncompacted` keeps the messages a compaction summarized instead of its summary. The file is
 * parsed in chunks of whole lines with yields between them; `signal` stops the read and parse.
 * A line longer than MAX_SESSION_LINE_CHARS is not parsed and its entry is left out, reported
 * through `onOversizedEntry`. pi's projection of the parsed entries is one synchronous call.
 * Rejects for anything but a regular file of at most `maxBytes`, which defaults to MAX_TRANSCRIPT_FILE_BYTES.
 * With `sessionDir`, the directory the session's subagent session files live in, rejects as well a file that
 * `resolveSessionFile` does not accept there.
 */
export async function loadSessionMessages(
  file: string,
  session: SessionReader,
  {
    uncompacted = false,
    signal,
    onOversizedEntry,
    maxBytes = MAX_TRANSCRIPT_FILE_BYTES,
    sessionDir,
    guard,
    onRead,
  }: {
    uncompacted?: boolean;
    signal?: AbortSignal;
    onOversizedEntry?: () => void;
    maxBytes?: number;
    sessionDir?: string;
    /** Refuses, with `sessionDir`, a session file another run claimed, before it is read. */
    guard?: SessionFileGuard;
    /** Called with the bytes of the file once it was read. */
    onRead?: (bytes: number) => void;
  } = {},
): Promise<TranscriptMessage[]> {
  const { content, bytes } = await readSessionFile(file, maxBytes, sessionDir, signal, guard);
  signal?.throwIfAborted();
  onRead?.(bytes);
  const entries: unknown[] = [];
  const add = (parsed: unknown[]) => {
    for (const entry of parsed) if (!isObject(entry) || entry.type !== 'session') entries.push(entry);
  };
  // pi parses each line on its own, so parsing whole-line chunks yields the same entries.
  let chunkStart = 0;
  for (let lineStart = 0; lineStart < content.length; ) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline < 0 ? content.length : newline + 1;
    const oversized = lineEnd - lineStart > MAX_SESSION_LINE_CHARS;
    if (oversized) {
      if (lineStart > chunkStart) add(session.parseSessionEntries(content.slice(chunkStart, lineStart)));
      add(oversizedEntry(content, lineStart));
      onOversizedEntry?.();
      chunkStart = lineEnd;
    }
    lineStart = lineEnd;
    // Scanning an oversized line is work too, so the chunk ends after one.
    if (oversized || lineStart - chunkStart >= PARSE_CHUNK_CHARS || lineStart === content.length) {
      if (lineStart > chunkStart) add(session.parseSessionEntries(content.slice(chunkStart, lineStart)));
      chunkStart = lineStart;
      if (lineStart < content.length) {
        await yieldToEventLoop();
        signal?.throwIfAborted();
      }
    }
  }
  signal?.throwIfAborted();
  const branch = activeBranch(entries);
  return session.buildSessionContext((uncompacted ? uncompactedBranch(branch) : branch) as never[]).messages as TranscriptMessage[];
}

/**
 * The entries from the root to the last entry, so that pi's projection, which does not detect a cycle, walks only a
 * validated branch. Entries of a session without ids, older than pi's tree format, are kept as they are: pi's walk
 * finds no parent among them.
 */
function activeBranch(entries: unknown[]): unknown[] {
  if (entries.every((entry) => !isObject(entry) || entry.id === undefined)) return entries;
  const walked = sessionBranch(entries);
  if (!walked.ok) throw new Error(INVALID_ENTRY_TREE);
  return walked.branch;
}

/**
 * The branch without compaction entries, each linked to the one before it, so that pi's projection keeps the
 * messages a compaction summarized. Entries without ids are kept as they are.
 */
function uncompactedBranch(path: unknown[]): unknown[] {
  if (!path.every((entry) => isObject(entry) && typeof entry.id === 'string')) return path;
  const branch: Record<string, unknown>[] = [];
  for (const entry of path as Record<string, unknown>[]) {
    if (entry.type === 'compaction') continue;
    branch.push({ ...entry, parentId: branch.at(-1)?.id ?? null });
  }
  return branch;
}

/**
 * The messages a live transcript dropped, from the un-compacted session file: those from the
 * attempt's first persisted message to its newest dropped one, found by their fingerprints among the
 * messages pi persists as message entries. Undefined while the file does not hold them yet.
 */
function droppedHead(fileMessages: readonly TranscriptMessage[], transcript: Transcript): TranscriptMessage[] | undefined {
  const { firstMessageId, lastOmittedId } = transcript;
  // Only messages pi does not persist as message entries were dropped.
  if (lastOmittedId === undefined) return [];
  const isAnchor = (message: TranscriptMessage, id: string | undefined) =>
    isPersistedMessage(message) && messageFingerprint(message) === id;
  // The newest match wins: a resumed session file holds the previous attempts before this one.
  for (let end = fileMessages.length - 1; end >= 0; end--) {
    if (!isAnchor(fileMessages[end]!, lastOmittedId)) continue;
    for (let start = end; start >= 0; start--) {
      if (isAnchor(fileMessages[start]!, firstMessageId)) return fileMessages.slice(start, end + 1);
    }
    return undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Transcript body

type ToolResult = Parameters<ToolExecutionComponent['updateResult']>[0];

function userText(message: TranscriptMessage): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => (block as { text: string }).text)
    .join('\n');
}

/** Cleaned copies by content block; the streaming message replaces a block when it changes, so unchanged blocks are cleaned once. */
const cleanedBlocks = new WeakMap<object, unknown>();

function cleanedBlock(block: unknown): unknown {
  if (!isObject(block)) return block;
  let cleaned = cleanedBlocks.get(block);
  if (cleaned === undefined) {
    if (block.type === 'text' && typeof block.text === 'string') cleaned = { ...block, text: displayText(block.text) };
    else if (block.type === 'thinking' && typeof block.thinking === 'string') cleaned = { ...block, thinking: displayText(block.thinking) };
    else cleaned = block;
    cleanedBlocks.set(block, cleaned);
  }
  return cleaned;
}

/** A copy of an assistant message whose text and thinking are safe to draw. */
function sanitizedAssistant(message: TranscriptMessage): TranscriptMessage {
  if (!Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(cleanedBlock) };
}

function toolCalls(message: TranscriptMessage): { id: string; name: string; arguments: unknown }[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter(
    (block): block is { id: string; name: string; arguments: unknown } =>
      isObject(block) && block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string',
  );
}

/**
 * A copy of untrusted tool-call arguments or result details whose strings are safe to draw: pi's
 * built-in renderers draw them as they are.
 */
function sanitizedValue(value: unknown): unknown {
  if (typeof value === 'string') return displayText(value);
  if (Array.isArray(value)) return value.map(sanitizedValue);
  if (isObject(value)) return sanitizedEntries(value);
  return value;
}

/**
 * Clean keys keep their names; a key changed by sanitizing gets a ` (n)` suffix until it is distinct,
 * so two keys that sanitize alike do not overwrite each other's values.
 */
function sanitizedEntries(value: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(value);
  const used = new Set(entries.flatMap(([key]) => (displayText(key) === key ? [key] : [])));
  // Each base resumes probing where it stopped, so many keys that sanitize alike stay linear.
  const nextSuffix = new Map<string, number>();
  return Object.fromEntries(
    entries.map(([key, entry]) => {
      let name = displayText(key);
      if (name !== key) {
        const base = name;
        let n = nextSuffix.get(base) ?? 2;
        while (used.has(name)) name = `${base} (${n++})`;
        nextSuffix.set(base, n);
        used.add(name);
      }
      return [name, sanitizedValue(entry)];
    }),
  );
}

/**
 * A result block safe to draw. Some of pi's native renderers, such as an edit or write error, draw result
 * text without removing escape sequences. With images off, pi draws an image's mime type as it is.
 */
function sanitizedResultBlock(block: unknown): unknown {
  if (!isObject(block)) return block;
  if (block.type === 'text' && typeof block.text === 'string')
    return { ...block, text: stripControlCharsByLine(stripAnsi(block.text), { keepTabs: true }) };
  if (block.type === 'image' && typeof block.mimeType === 'string') return { ...block, mimeType: singleLine(block.mimeType) };
  return block;
}

function toToolResult(value: unknown, isError: boolean): ToolResult {
  const bounded = depthBounded(value);
  const result = isObject(bounded) ? bounded : {};
  return {
    content: Array.isArray(result.content) ? (result.content.map(sanitizedResultBlock) as ToolResult['content']) : [],
    details: sanitizedValue(result.details),
    isError,
  };
}

/** The laid-out content of a transcript body; only the components in a requested range are drawn. */
interface BodyLayout {
  readonly lineCount: number;
  /**
   * The lines in the range, or undefined when drawing them found a component whose height changed
   * unannounced; the layout is then corrected and the caller places the range again.
   */
  lines(start: number, end: number): string[] | undefined;
}

interface BodySource {
  /** Identity of what is drawn; the component caches are rebuilt when it changes. */
  key: object;
  /**
   * Messages that change only by growing at the end, or by losing their oldest: a released run's, or the dropped head
   * of a live one.
   */
  head: readonly TranscriptMessage[];
  /** How many messages were removed from the front of `head` since it became the source; changes only when that happens. */
  headStart?: number;
  /** The live transcript, drawn after the head. */
  transcript: Transcript | undefined;
}

/** Where a line of the body is: a component and a line within it, kept across height changes above it. */
export interface BodyAnchor {
  component: Component;
  offset: number;
}

/**
 * Builds and keeps pi's message components for one transcript in display order, with their heights
 * and first lines, updated as the transcript changes. The head is indexed once; the live part is
 * bounded by the live transcript's limits and placed again on each layout.
 */
class TranscriptBody {
  private messageComponents = new Map<TranscriptMessage, Component>();
  private tools = new Map<string, ToolExecutionComponent>();
  private appliedResults = new Map<string, unknown>();
  /** Serialized arguments last given to each tool component, and whether they were completed. */
  private appliedArgs = new Map<string, { json: string; complete: boolean; hasArgs: boolean }>();
  private streamingComponent: AssistantMessageComponent | undefined;
  /** The toolResult messages of the head, by tool call id. */
  private headResults = new Map<string, TranscriptMessage>();
  /** The ids of the tool calls of the indexed head messages that carry arguments. */
  private headArgs = new Set<string>();
  private headMessages = 0;
  /** `BodySource.headStart` when the head was indexed. */
  private headStart = 0;
  /** Components of the head, which precede the live components. */
  private headComponents = 0;

  private order: Component[] = [];
  private heights: number[] = [];
  /** `starts[i]` is the first line of `order[i]`; `starts[order.length]` is the line count. */
  private starts: number[] = [0];
  private positions = new Map<Component, number>();
  /** The first index whose start is out of date. */
  private dirtyFrom = 0;
  /** Line count of each component at `width`, as last drawn. */
  private measured = new WeakMap<Component, number>();
  private width: number | undefined;
  /** Components whose content changed since they were last drawn. */
  private changed = new Set<Component>();
  /** Components drawn in the current frame. */
  private drawn = new Map<Component, readonly string[]>();
  private cursor = 0;

  readonly key: object;
  private readonly tui: ViewerTui;
  private readonly cwd: string;
  private expanded: boolean;

  constructor(key: object, tui: ViewerTui, cwd: string, expanded: boolean) {
    this.key = key;
    this.tui = tui;
    this.cwd = cwd;
    this.expanded = expanded;
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    for (const tool of this.tools.values()) {
      tool.setExpanded(expanded);
      this.markChanged(tool);
    }
  }

  invalidate(): void {
    this.width = undefined;
    for (const component of this.messageComponents.values()) component.invalidate();
    for (const tool of this.tools.values()) tool.invalidate();
    this.streamingComponent?.invalidate();
  }

  get lineCount(): number {
    return this.starts[this.order.length]!;
  }

  /** Brings the index up to date with the source; draws only new and changed components. */
  layout(source: BodySource, width: number): BodyLayout {
    this.drawn = new Map();
    if (width !== this.width) {
      this.width = width;
      this.measured = new WeakMap();
      for (const component of this.order) this.markChanged(component);
    }
    if ((source.headStart ?? 0) !== this.headStart) {
      // The oldest head messages were released: the head is placed again from its new start, reusing the components
      // of the messages it kept, and the released ones are pruned below.
      this.headStart = source.headStart ?? 0;
      this.restartHead();
    }
    // A forgotten tool component was placed in the head, which is placed again to put the new one there.
    if (this.reconcileTools(source)) this.restartHead();
    this.cursor = this.headComponents;
    for (; this.headMessages < source.head.length; this.headMessages++) {
      const message = source.head[this.headMessages]!;
      this.indexMessage(message, this.headResults, source.transcript);
      for (const call of toolCalls(message)) if (call.arguments !== undefined) this.headArgs.add(call.id);
    }
    this.headComponents = this.cursor;
    if (source.transcript) this.indexLive(source.transcript);
    else this.streamingComponent = undefined;
    for (let i = this.cursor; i < this.order.length; i++) {
      if (this.positions.get(this.order[i]!) === i) this.positions.delete(this.order[i]!);
    }
    if (this.cursor < this.order.length) {
      this.order.length = this.cursor;
      this.heights.length = this.cursor;
      this.dirtyFrom = Math.min(this.dirtyFrom, this.cursor);
    }
    for (const component of this.changed) {
      const i = this.positions.get(component);
      if (i !== undefined) this.setHeight(i, this.draw(component).length);
      else this.measured.delete(component);
    }
    this.changed.clear();
    this.updateStarts();
    this.prune();
    return this;
  }

  /**
   * Drops the components and applied state of messages and tools no longer placed, such as those the live transcript
   * dropped. Every placed component but the streaming one is in exactly one of the maps, so maps larger than the
   * placed components besides it mean some entry is stale.
   */
  private prune(): void {
    const streaming = this.streamingComponent !== undefined && this.positions.has(this.streamingComponent) ? 1 : 0;
    if (this.messageComponents.size + this.tools.size <= this.positions.size - streaming) return;
    for (const [message, component] of this.messageComponents) {
      if (!this.positions.has(component)) this.messageComponents.delete(message);
    }
    for (const [id, tool] of this.tools) {
      if (this.positions.has(tool)) continue;
      this.tools.delete(id);
      this.appliedArgs.delete(id);
      this.appliedResults.delete(id);
    }
  }

  lines(start: number, end: number): string[] | undefined {
    const lines: string[] = [];
    for (let i = this.indexAt(start); i < this.order.length && this.starts[i]! < end; i++) {
      const drawn = this.draw(this.order[i]!);
      if (drawn.length !== this.heights[i]) {
        this.setHeight(i, drawn.length);
        this.updateStarts();
        return undefined;
      }
      lines.push(...drawn.slice(Math.max(0, start - this.starts[i]!), end - this.starts[i]!));
    }
    return lines;
  }

  /** The component holding the line and the line's offset in it; undefined past the end. */
  anchorAt(line: number): BodyAnchor | undefined {
    if (line < 0 || line >= this.lineCount) return undefined;
    const i = this.indexAt(line);
    return { component: this.order[i]!, offset: line - this.starts[i]! };
  }

  /** The line an anchor now points at; undefined once its component is gone. */
  lineOf(anchor: BodyAnchor): number | undefined {
    const i = this.positions.get(anchor.component);
    if (i === undefined) return undefined;
    return this.starts[i]! + Math.min(anchor.offset, Math.max(0, this.heights[i]! - 1));
  }

  /** The last component starting at or before the line. */
  private indexAt(line: number): number {
    let low = 0;
    let high = this.order.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid]! <= line) low = mid;
      else high = mid - 1;
    }
    return low;
  }

  private draw(component: Component): readonly string[] {
    let lines = this.drawn.get(component);
    if (!lines) {
      lines = component.render(this.width!);
      // pi links a native tool's path argument to a file URL; in a transcript that path is the child's input. pi's
      // Markdown links any target the transcript text names, so other components keep only allowed links.
      lines = lines.map(component instanceof ToolExecutionComponent ? stripHyperlinks : stripDisallowedHyperlinks);
      this.drawn.set(component, lines);
      this.measured.set(component, lines.length);
    }
    return lines;
  }

  private markChanged(component: Component): void {
    this.changed.add(component);
    this.drawn.delete(component);
  }

  private setHeight(i: number, height: number): void {
    if (this.heights[i] === height) return;
    this.heights[i] = height;
    this.dirtyFrom = Math.min(this.dirtyFrom, i);
  }

  private updateStarts(): void {
    if (this.dirtyFrom >= this.starts.length) return;
    this.starts.length = this.order.length + 1;
    for (let i = this.dirtyFrom; i < this.order.length; i++) this.starts[i + 1] = this.starts[i]! + this.heights[i]!;
    this.dirtyFrom = Infinity;
  }

  /** Puts the component at the cursor. */
  private place(component: Component): void {
    const i = this.cursor++;
    const previous = this.order[i];
    if (previous !== component) {
      if (previous !== undefined && this.positions.get(previous) === i) this.positions.delete(previous);
      this.order[i] = component;
      this.positions.set(component, i);
      this.heights[i] = -1;
    }
    const height = this.changed.has(component) ? undefined : this.measured.get(component);
    this.changed.delete(component);
    this.setHeight(i, height ?? this.draw(component).length);
  }

  /** Whether the component was placed in this layout. */
  private placed(component: Component): boolean {
    const i = this.positions.get(component);
    return i !== undefined && i < this.cursor && this.order[i] === component;
  }

  private indexMessage(message: TranscriptMessage, results: Map<string, TranscriptMessage>, transcript: Transcript | undefined): void {
    if (message.role === 'user')
      this.place(this.messageComponent(message, () => new UserMessageComponent(displayText(userText(message)), getMarkdownTheme())));
    else if (message.role === 'assistant') {
      this.place(
        this.messageComponent(
          message,
          () =>
            new AssistantMessageComponent(
              sanitizedAssistant(depthBounded(message) as TranscriptMessage) as never,
              false,
              getMarkdownTheme(),
            ),
        ),
      );
      for (const call of toolCalls(message)) this.place(this.tool(call.id, call.name, call.arguments, true));
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      results.set(message.toolCallId, message);
      // The toolResult message holds the full result; a running tool's state is newer.
      if (transcript?.tools.get(message.toolCallId)?.status !== 'running') this.applyResultMessage(message.toolCallId, message);
    }
  }

  private indexLive(transcript: Transcript): void {
    const liveResults = new Map<string, TranscriptMessage>();
    for (const message of transcript.messages) this.indexMessage(message, liveResults, transcript);
    const streaming = transcript.streaming;
    if (streaming) {
      this.streamingComponent ??= new AssistantMessageComponent(undefined, false, getMarkdownTheme());
      this.streamingComponent.updateContent(sanitizedAssistant(depthBounded(streaming) as TranscriptMessage) as never, true);
      this.markChanged(this.streamingComponent);
      this.place(this.streamingComponent);
      for (const call of toolCalls(streaming)) this.place(this.tool(call.id, call.name, call.arguments, false));
    } else this.streamingComponent = undefined;
    for (const state of transcript.tools.values()) {
      const tool = this.tool(state.toolCallId, state.toolName, state.args, true);
      if (!this.placed(tool)) this.place(tool);
      if (state.status === 'done') {
        const message = liveResults.get(state.toolCallId) ?? this.headResults.get(state.toolCallId);
        if (message) this.applyResultMessage(state.toolCallId, message);
        // The tool state's result is capped; it is shown only without the toolResult message.
        else this.applyResult(state.toolCallId, state.result, () => toToolResult(state.result, state.isError === true), false);
      } else if (state.partialResult !== undefined) {
        this.applyResult(state.toolCallId, state.partialResult, () => toToolResult(state.partialResult, false), true);
      }
    }
  }

  private restartHead(): void {
    this.headMessages = 0;
    this.headComponents = 0;
    this.headResults = new Map();
    this.headArgs = new Set();
  }

  /**
   * Keeps a tool payload only while a current source carries it: forgets a tool's component and applied entries when
   * it holds arguments that no head message, live or streaming message, or tool state carries any more, or a result
   * that no toolResult message or tool state carries any more. The tool is then drawn again from its current sources.
   * Returns whether a forgotten component was placed in the head.
   */
  private reconcileTools(source: BodySource): boolean {
    const transcript = source.transcript;
    const args = new Set<string>();
    const results = new Set<string>();
    const scan = (message: TranscriptMessage) => {
      for (const call of toolCalls(message)) if (call.arguments !== undefined) args.add(call.id);
      if (message.role === 'toolResult' && typeof message.toolCallId === 'string') results.add(message.toolCallId);
    };
    // Head messages not indexed yet are sources too: they were live messages until this layout.
    for (let i = this.headMessages; i < source.head.length; i++) scan(source.head[i]!);
    for (const message of transcript?.messages ?? []) scan(message);
    if (transcript?.streaming) scan(transcript.streaming);
    let inHead = false;
    for (const [id, tool] of this.tools) {
      const state = transcript?.tools.get(id);
      const hasArgs = this.headArgs.has(id) || args.has(id) || state?.args !== undefined;
      const hasResult = results.has(id) || this.headResults.has(id) || state?.result !== undefined || state?.partialResult !== undefined;
      const argsDropped = this.appliedArgs.get(id)?.hasArgs === true && !hasArgs;
      // A result withheld from the state is applied as undefined, which holds nothing.
      const resultDropped = this.appliedResults.get(id) !== undefined && !hasResult;
      if (!argsDropped && !resultDropped) continue;
      const i = this.positions.get(tool);
      if (i !== undefined && i < this.headComponents) inHead = true;
      this.tools.delete(id);
      this.appliedArgs.delete(id);
      this.appliedResults.delete(id);
    }
    return inHead;
  }

  private messageComponent(message: TranscriptMessage, create: () => Component): Component {
    let component = this.messageComponents.get(message);
    if (!component) {
      component = create();
      this.messageComponents.set(message, component);
    }
    return component;
  }

  private tool(id: string, name: string, args: unknown, argsComplete: boolean): ToolExecutionComponent {
    // Each updateArgs and setArgsComplete schedules a pi render, so calling them on every render would loop.
    // Completed arguments no longer change, so they are not serialized again.
    let tool = this.tools.get(id);
    let applied = this.appliedArgs.get(id);
    if (!tool) {
      // pi draws the name as the title of a tool without a definition.
      tool = new ToolExecutionComponent(
        singleLine(name),
        id,
        sanitizedValue(depthBounded(args)),
        { showImages: false },
        toolDefinitionFor(name, this.cwd) as never,
        this.uiFor(() => tool) as never,
        this.cwd,
      );
      tool.setExpanded(this.expanded);
      this.tools.set(id, tool);
      applied = {
        json: argsComplete ? '' : (JSON.stringify(depthBounded(args)) ?? ''),
        complete: false,
        hasArgs: args !== undefined,
      };
      this.appliedArgs.set(id, applied);
    } else if (applied && !applied.complete) {
      const bounded = depthBounded(args);
      const json = JSON.stringify(bounded) ?? '';
      if (applied.json !== json) {
        tool.updateArgs(sanitizedValue(bounded));
        applied.json = json;
        applied.hasArgs ||= bounded !== undefined;
        this.markChanged(tool);
      }
    }
    if (argsComplete && applied && !applied.complete) {
      tool.setArgsComplete();
      applied.complete = true;
      // Completed arguments are not compared again, so no serialized copy is kept.
      applied.json = '';
      this.markChanged(tool);
    }
    return tool;
  }

  /**
   * The TUI as a component sees it: a render it requests, as when pi's image transcoder finishes,
   * also marks the component changed, so that its height is measured again before the next frame.
   */
  private uiFor(component: () => Component | undefined): ViewerTui {
    return Object.create(this.tui, {
      requestRender: {
        value: () => {
          const target = component();
          if (target) this.markChanged(target);
          this.tui.requestRender();
        },
      },
    }) as ViewerTui;
  }

  private applyResultMessage(id: string, message: TranscriptMessage): void {
    this.applyResult(id, message, () => toToolResult(message, message.isError === true), false);
  }

  private applyResult(id: string, source: unknown, result: () => ToolResult, isPartial: boolean): void {
    const tool = this.tools.get(id);
    if (!tool || this.appliedResults.get(id) === source) return;
    this.appliedResults.set(id, source);
    tool.markExecutionStarted();
    tool.updateResult(result(), isPartial);
    this.markChanged(tool);
  }
}

// ---------------------------------------------------------------------------
// Viewer component

export interface ViewerResult {
  /** Return to the agents panel rather than the editor. */
  backToPanel: boolean;
  /** The run shown when the viewer closed. */
  agentId: string;
}

/** What the viewer needs of the TUI; the real `TUI` in production. */
export interface ViewerTui {
  requestRender(): void;
  readonly terminal: { readonly rows: number };
}

export interface TranscriptViewerOptions {
  /**
   * The runs to show. The extension passes its registry, whose `sessionFileGuard` refuses a session file another run
   * owns; it is optional only so that test fakes may omit it.
   */
  registry: Pick<Registry, 'list' | 'get' | 'subscribe' | 'stop'> & Partial<Pick<Registry, 'sessionFileGuard'>>;
  agentId: string;
  tui: ViewerTui;
  theme: ViewerTheme;
  keybindings: Pick<KeybindingsManager, 'matches'>;
  /** The working directory of the runs, for the built-in tool renderers. */
  cwd: string;
  openedFromPanel: boolean;
  now: () => number;
  session: SessionReader;
  /** The directory the session's subagent session files live in; a session file is loaded only from below it. */
  sessionDir?: string;
  done: (result: ViewerResult) => void;
  /** Aborts when the owning session generation ends; the viewer then stops reacting to events and reads. */
  signal?: AbortSignal;
}

export interface TranscriptViewer extends Component {
  readonly agentId: string;
  readonly following: boolean;
  readonly toolsExpanded: boolean;
  handleInput(data: string): void;
  dispose(): void;
}

type SessionLoad =
  | { status: 'loaded'; key: object; messages: TranscriptMessage[]; oversized: number; bytes: number }
  | { status: 'failed'; error: string };

/** Released runs whose loaded transcripts a viewer keeps; the least recently shown beyond it is read again when shown. */
export const MAX_CACHED_SESSION_LOADS = 8;
/**
 * Raw bytes of the session files whose loaded transcripts a viewer keeps together; the least recently shown beyond it is
 * read again when shown. The run shown last stays cached whatever its size.
 */
export const MAX_CACHED_SESSION_LOAD_BYTES = 64 * 1024 * 1024;

/** How long the viewer waits before reading a session file again that did not yet hold the dropped messages. */
const HISTORY_RETRY_MS = 200;
const HISTORY_RETRIES = 5;

/** What a live history keeps once it exceeds `MAX_TRANSCRIPT_FILE_BYTES` and its oldest messages are released. */
const HISTORY_TRIMMED_BYTES = (MAX_TRANSCRIPT_FILE_BYTES * 3) / 4;

/** The messages a live transcript dropped, for a viewer that shows its full history. */
interface LiveHistory {
  /** The run the transcript belongs to. */
  owner: string;
  /** The dropped messages, oldest first, once read. */
  head: TranscriptMessage[] | undefined;
  /** The serialized bytes of each message of `head`. */
  headSizes: number[];
  /** The sum of `headSizes`, kept at most `MAX_TRANSCRIPT_FILE_BYTES`. */
  headBytes: number;
  /** Messages released from the front of `head` since it was read. */
  headStart: number;
  reading: boolean;
  retries: number;
  /** The dropped count when the session file was last read; a new read waits for more drops. */
  readAt: number;
  /** The live messages and dropped count when `head` was last brought up to date. */
  live: TranscriptMessage[];
  liveOmitted: number;
  /** The reads gave up without finding the dropped messages in the session file. */
  unavailable: boolean;
}

const fixedLines = (lines: string[]): BodyLayout => ({ lineCount: lines.length, lines: (start, end) => lines.slice(start, end) });

const NO_MESSAGES: readonly TranscriptMessage[] = [];

export function createTranscriptViewer(options: TranscriptViewerOptions): TranscriptViewer {
  const { registry, tui, theme, keybindings, cwd, now, session, sessionDir, done } = options;
  let agentId = options.agentId;
  let scroll = initialScroll();
  let metrics: ScrollMetrics = { contentLines: 0, viewportLines: 0 };
  let toolsExpanded = false;
  let body: TranscriptBody | undefined;
  /** The body line at the top of a detached view, and the scroll position it was at. */
  let anchor: (BodyAnchor & { top: number }) | undefined;
  let disposed = false;
  // Keyed by the released transcript, so each finished start or resume of a run is read once; least recently shown first.
  const loads = new Map<Transcript, SessionLoad>();
  /** The released transcript being read; the read is abandoned once another run is shown. */
  let pendingLoad: { transcript: Transcript; controller: AbortController } | undefined;
  const lifetime = new AbortController();
  // Separate from `loads`: a transcript is released in place, and its full history is read afresh then.
  const liveHistories = new Map<Transcript, LiveHistory>();
  const retryTimers = new Set<NodeJS.Timeout>();

  const unsubscribe = registry.subscribe((view) => {
    if (disposed) return;
    dropEndedHistories();
    if (view.agentId === agentId) tui.requestRender();
  });

  /** Drops the live history of every run that ended, was resumed or left the registry, whether or not it is shown. */
  function dropEndedHistories(): void {
    for (const [transcript, history] of liveHistories) {
      const run = registry.get(history.owner);
      if (transcript.released || run === undefined || run.transcript !== transcript || !isActive(run)) liveHistories.delete(transcript);
    }
  }

  function teardown(): void {
    if (disposed) return;
    disposed = true;
    cancelPendingLoad();
    lifetime.abort();
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
    options.signal?.removeEventListener('abort', teardown);
    unsubscribe();
  }
  if (options.signal?.aborted) teardown();
  else options.signal?.addEventListener('abort', teardown, { once: true });

  function cancelPendingLoad(): void {
    pendingLoad?.controller.abort();
    pendingLoad = undefined;
  }

  /** Marks the load as the most recently shown and evicts the least recently shown beyond the limit. */
  function remember(transcript: Transcript, load: SessionLoad): void {
    loads.delete(transcript);
    loads.set(transcript, load);
    for (const oldest of loads.keys()) {
      if (loads.size <= 1) break;
      if (loads.size <= MAX_CACHED_SESSION_LOADS && cachedLoadBytes() <= MAX_CACHED_SESSION_LOAD_BYTES) break;
      loads.delete(oldest);
    }
  }

  function cachedLoadBytes(): number {
    let bytes = 0;
    for (const load of loads.values()) if (load.status === 'loaded') bytes += load.bytes;
    return bytes;
  }

  /** What the run `owner` may read of the session files other runs claim. */
  function guardOf(owner: string): SessionFileGuard | undefined {
    return registry.sessionFileGuard?.(owner);
  }

  function startLoad(transcript: Transcript, file: string, owner: string): void {
    const controller = new AbortController();
    pendingLoad = { transcript, controller };
    let oversized = 0;
    let bytes = 0;
    const guard = guardOf(owner);
    const onRead = (read: number) => (bytes = read);
    loadSessionMessages(file, session, { signal: controller.signal, onOversizedEntry: () => oversized++, sessionDir, guard, onRead })
      .then(
        (messages): SessionLoad => ({ status: 'loaded', key: {}, messages, oversized, bytes }),
        (error: unknown): SessionLoad => ({ status: 'failed', error: error instanceof Error ? error.message : String(error) }),
      )
      .then((load) => {
        if (controller.signal.aborted) return;
        pendingLoad = undefined;
        remember(transcript, load);
        tui.requestRender();
      })
      // A render failure has no caller to report to; extension code must not write to stdout or stderr.
      .catch(() => {});
  }

  /**
   * A live run whose transcript dropped its oldest messages: they are read from the session file,
   * then extended with the messages seen live as the transcript drops them.
   */
  function liveSourceOf(transcript: Transcript, file: string | undefined, owner: string): BodySource {
    const live: BodySource = { key: transcript, head: NO_MESSAGES, transcript };
    const omitted = transcript.omittedMessages;
    if (omitted === 0 || file === undefined) return live;
    let history = liveHistories.get(transcript);
    if (!history) {
      history = {
        owner,
        head: undefined,
        headSizes: [],
        headBytes: 0,
        headStart: 0,
        reading: false,
        retries: 0,
        readAt: 0,
        live: [],
        liveOmitted: 0,
        unavailable: false,
      };
      liveHistories.set(transcript, history);
    }
    if (history.head && history.liveOmitted < omitted) {
      const dropped = omitted - history.liveOmitted;
      if (dropped <= history.live.length) appendHistory(history, history.live.slice(0, dropped));
      // Messages were dropped between two renders unseen.
      else history.head = undefined;
    }
    if (!history.head && !history.reading && history.retries === 0 && omitted > history.readAt) {
      readHistory(transcript, history, file, owner);
    }
    if (!history.head) return live;
    history.live = [...transcript.messages];
    history.liveOmitted = omitted;
    // Keyed by the head, which is replaced when it is read afresh and otherwise grows or loses its oldest messages.
    return { key: history.head, head: history.head, headStart: history.headStart, transcript };
  }

  /**
   * Appends messages the live transcript dropped to the history. Past `MAX_TRANSCRIPT_FILE_BYTES` the oldest are
   * released down to `HISTORY_TRIMMED_BYTES`, so the head is placed again only once per such span of appended bytes.
   */
  function appendHistory(history: LiveHistory, messages: readonly TranscriptMessage[]): void {
    const head = history.head!;
    for (const message of messages) {
      const bytes = messageBytes(message);
      head.push(message);
      history.headSizes.push(bytes);
      history.headBytes += bytes;
    }
    trimHistory(history);
  }

  function trimHistory(history: LiveHistory): void {
    const head = history.head!;
    if (history.headBytes <= MAX_TRANSCRIPT_FILE_BYTES) return;
    let released = 0;
    while (released < head.length - 1 && history.headBytes > HISTORY_TRIMMED_BYTES) {
      history.headBytes -= history.headSizes[released]!;
      released++;
    }
    head.splice(0, released);
    history.headSizes.splice(0, released);
    history.headStart += released;
  }

  function isSelected(transcript: Transcript): boolean {
    return registry.get(agentId)?.transcript === transcript;
  }

  /** Stops reading the history of a transcript no longer shown; showing it again reads it afresh. */
  function rearm(history: LiveHistory): void {
    history.retries = 0;
    history.readAt = 0;
  }

  /** Reads the dropped messages, matched against the live transcript when the read completes. */
  function readHistory(transcript: Transcript, history: LiveHistory, file: string, owner: string): void {
    history.reading = true;
    history.readAt = transcript.omittedMessages;
    const settle = (messages: TranscriptMessage[] | undefined) => {
      history.reading = false;
      if (disposed || transcript.released) return;
      if (!isSelected(transcript)) return rearm(history);
      const head = messages && droppedHead(messages, transcript);
      if (head) {
        history.head = head;
        history.headSizes = head.map(messageBytes);
        history.headBytes = history.headSizes.reduce((sum, bytes) => sum + bytes, 0);
        history.headStart = 0;
        trimHistory(history);
        history.live = [...transcript.messages];
        history.liveOmitted = transcript.omittedMessages;
        history.retries = 0;
        history.unavailable = false;
        tui.requestRender();
      } else if (history.retries < HISTORY_RETRIES) {
        // The child may not have written the messages yet; no later event may come to prompt another read.
        history.retries++;
        const timer = setTimeout(() => {
          retryTimers.delete(timer);
          if (disposed || transcript.released) return;
          if (isSelected(transcript)) readHistory(transcript, history, file, owner);
          else rearm(history);
        }, HISTORY_RETRY_MS);
        retryTimers.add(timer);
      } else {
        history.retries = 0;
        history.unavailable = true;
        tui.requestRender();
      }
    };
    loadSessionMessages(file, session, { uncompacted: true, signal: lifetime.signal, sessionDir, guard: guardOf(owner) })
      .then(settle, () => settle(undefined))
      // A render failure has no caller to report to; extension code must not write to stdout or stderr.
      .catch(() => {});
  }

  /** What to draw for the run: a transcript source, or a notice line. */
  function sourceOf(run: RunView): BodySource | string {
    const transcript = run.transcript;
    if (!transcript.released) return liveSourceOf(transcript, run.sessionFile, run.agentId);
    if (run.sessionFile === undefined) return 'The transcript is no longer in memory and the run has no session file.';
    const load = loads.get(transcript);
    if (!load) {
      if (!pendingLoad) startLoad(transcript, run.sessionFile, run.agentId);
      return 'Loading the transcript…';
    }
    remember(transcript, load);
    if (load.status === 'failed') return `Could not load the transcript: ${singleLine(load.error)}`;
    return { key: load.key, head: load.messages, transcript: undefined };
  }

  function statusLines(run: RunView): string[] {
    const transcript = run.transcript;
    const load = transcript.released ? loads.get(transcript) : undefined;
    const lines: string[] = [];
    if (load?.status === 'loaded' && load.oversized > 0) {
      const count = load.oversized;
      const limit = `${MAX_SESSION_LINE_CHARS / (1024 * 1024)} MiB`;
      lines.push(theme.fg('warning', `${count} session ${count === 1 ? 'entry' : 'entries'} over ${limit} not shown.`));
    }
    const history = transcript.released ? undefined : liveHistories.get(transcript);
    if (history?.unavailable && !history.head) {
      lines.push(theme.fg('warning', 'Earlier messages could not be loaded from the session file; only the recent ones are shown.'));
    }
    lines.push(
      ...transcript.extensionErrors.map((error) =>
        theme.fg('error', `Extension error in ${singleLine(error.extensionPath)} (${singleLine(error.event)}): ${singleLine(error.error)}`),
      ),
    );
    const status = transcript.status;
    if (status?.kind === 'retrying') {
      lines.push(
        theme.fg(
          'warning',
          `Retrying (${status.attempt}/${status.maxAttempts})${status.errorMessage ? `: ${singleLine(status.errorMessage)}` : ''}`,
        ),
      );
    } else if (status?.kind === 'compacting') lines.push(theme.fg('muted', 'Compacting the context…'));
    if (run.reason && !isActive(run)) lines.push(theme.fg('muted', singleLine(run.reason)));
    return lines;
  }

  /** The run's content: the transcript body, or a notice, followed by its status lines. */
  function contentOf(run: RunView | undefined, width: number): BodyLayout {
    if (pendingLoad && pendingLoad.transcript !== run?.transcript) cancelPendingLoad();
    if (!run) return fixedLines([theme.fg('muted', 'This agent is no longer in the session.')]);
    const source = sourceOf(run);
    const status = statusLines(run);
    if (typeof source === 'string') {
      body = undefined;
      return fixedLines([theme.fg(source.startsWith('Could not') ? 'error' : 'muted', source), ...status]);
    }
    if (body?.key !== source.key) body = new TranscriptBody(source.key, tui, cwd, toolsExpanded);
    const layout = body.layout(source, width);
    return {
      get lineCount() {
        return layout.lineCount + status.length;
      },
      lines: (start, end) => {
        const lines = layout.lines(start, Math.min(end, layout.lineCount));
        return lines && [...lines, ...status.slice(Math.max(0, start - layout.lineCount), Math.max(0, end - layout.lineCount))];
      },
    };
  }

  function switchTo(nextId: string): void {
    if (nextId === agentId) return;
    agentId = nextId;
    cancelPendingLoad();
    body = undefined;
    scroll = initialScroll();
    tui.requestRender();
  }

  return {
    get agentId() {
      return agentId;
    },
    get following() {
      return scroll.follow;
    },
    get toolsExpanded() {
      return toolsExpanded;
    },
    render(width: number): string[] {
      dropEndedHistories();
      const run = registry.get(agentId);
      const rows = Math.max(CHROME_LINES, tui.terminal.rows);
      const viewportLines = rows - CHROME_LINES;
      const content = contentOf(run, width);
      let lines: string[] | undefined;
      do {
        // A detached view stays on the line it showed while components above it change height.
        const anchored = anchor && !scroll.follow && scroll.top === anchor.top && body ? body.lineOf(anchor) : undefined;
        if (anchored !== undefined) scroll = { top: anchored, follow: false };
        metrics = { contentLines: content.lineCount, viewportLines };
        scroll = settleScroll(scroll, metrics);
        if (anchor && anchored !== undefined) anchor.top = scroll.top;
        lines = content.lines(scroll.top, scroll.top + viewportLines);
      } while (!lines);
      const at = !scroll.follow ? body?.anchorAt(scroll.top) : undefined;
      anchor = at && { ...at, top: scroll.top };
      const visible = lines.map((line) => truncateToWidth(line, width));
      while (visible.length < viewportLines) visible.push('');
      const header = run ? viewerHeader(run, { now: now(), width, theme }) : truncateToWidth(` ${agentId} · not found`, width);
      const separator = theme.fg('dim', '─'.repeat(Math.max(0, width)));
      return [header, separator, ...visible, separator, viewerFooter({ width, theme })];
    },
    invalidate(): void {
      body?.invalidate();
    },
    handleInput(data: string): void {
      const action = viewerKeyAction(data, keybindings);
      switch (action) {
        case undefined:
          return;
        case 'close':
          return done({ backToPanel: options.openedFromPanel, agentId });
        case 'previous':
          return switchTo(adjacentRunId(registry.list(), agentId, -1));
        case 'next':
          return switchTo(adjacentRunId(registry.list(), agentId, 1));
        case 'toggleTools':
          toolsExpanded = !toolsExpanded;
          body?.setExpanded(toolsExpanded);
          tui.requestRender();
          return;
        case 'stop': {
          const run = registry.get(agentId);
          if (!run || !isActive(run)) return;
          registry.stop(agentId).catch(() => {});
          tui.requestRender();
          return;
        }
        default:
          scroll = scrollViewer(scroll, action, metrics);
          tui.requestRender();
      }
    },
    dispose: teardown,
  };
}
