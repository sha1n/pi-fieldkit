import type { Theme, ToolRendererResolver, ToolRenderers } from '@earendil-works/pi-coding-agent';
import {
  Box,
  type Component,
  Container,
  getCapabilities,
  getImageDimensions,
  imageFallback,
  sliceByColumn,
  Text,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { singleLine, stripAnsi, stripControlChars, stripControlCharsByLine } from '../../lib/terminal.ts';
import type { CollapseStyle } from './settings.ts';

type RenderCall = NonNullable<ToolRenderers['renderCall']>;
type RenderResult = NonNullable<ToolRenderers['renderResult']>;
type ToolResult = Parameters<RenderResult>[0];
type RenderContext = Parameters<RenderResult>[3];
type MouseEvent = Parameters<NonNullable<Component['handleMouse']>>[0];

// Mirror pi 1.7.0's tool-execution.ts, render-utils.ts and utils/shell.ts, which pi does not export; escape sequences
// are removed by lib/terminal's linear stripAnsi instead of pi's regex, whose OSC branch is quadratic on unterminated
// strings. test/collapse-tool-output.test.ts compares the result with pi's own ToolExecutionComponent.
const FALLBACK_PREVIEW_LINES = 10;
/** Characters of output text, line breaks included, the collapsed generic output shows at most, counted before styling and wrapping. */
export const MAX_COLLAPSED_PREVIEW_CHARS = 1024;
const COLLAPSED_ARGS_CHARS = 100;
// pi-tui's dimension lookup decodes all the base64 it gets; the PNG and JPEG headers it reads come first.
const IMAGE_DIMENSION_BASE64_CHARS = 64 * 1024;
const MIN_PRUNE_SIZE = 64;
const PREVIEW_CHARS = 200;
// Arguments are sliced before sanitizing so that a huge argument is not scanned on every render; the slack
// leaves room for escape sequences and whitespace that sanitizing removes.
const PREVIEW_RAW_CHARS = PREVIEW_CHARS * 4;
const PREVIEW_KEYS = {
  bash: 'command',
  read: 'path',
  write: 'path',
  edit: 'path',
  ls: 'path',
  grep: 'pattern',
  find: 'pattern',
  Agent: 'description',
  WebSearch: 'query',
  SendMessage: 'message',
  TaskStop: 'task_id',
  codemode: 'code',
} as const satisfies Record<string, string>;
const PATH_SCOPED_TOOLS: ReadonlySet<string> = new Set(['grep', 'find']);
const INTERLINEAR_ANNOTATIONS = /[\uFFF9-\uFFFB]/g;

export interface CollapseRendererOptions {
  /** The current style, read at every render. */
  style(): CollapseStyle;
  /** Whether rows may be drawn by pi's TUI; otherwise the underlying renderers pass through unchanged. */
  active(): boolean;
}

export interface CollapseResolver {
  resolve: ToolRendererResolver;
  /** Redraws every live row this resolver wrapped, so that it follows a changed style. */
  refresh(): void;
}

/**
 * Wraps every defined tool's renderers so that collapsed rows follow the current style.
 * A tool without a definition passes through, so pi keeps its raw view of it.
 */
export function createCollapseResolver(options: CollapseRendererOptions): CollapseResolver {
  const key = Symbol('collapseToolOutput');
  // Weak, so rows pi drops from the chat can be collected.
  const rows = new Set<WeakRef<WrapperState>>();
  // Handles of collected rows are dropped once the set doubles, so rebuilds and exports without a refresh stay bounded.
  let pruneAt = MIN_PRUNE_SIZE;
  const prune = () => {
    for (const ref of rows) if (ref.deref() === undefined) rows.delete(ref);
    pruneAt = Math.max(MIN_PRUNE_SIZE, rows.size * 2);
  };
  const rowState = (ctx: RenderContext): WrapperState => {
    const row = ctx.state as Record<symbol, WrapperState | undefined>;
    let state = row[key];
    if (state === undefined) {
      state = { resultShown: false, callLines: 0, invalidate: ctx.invalidate };
      row[key] = state;
      rows.add(new WeakRef(state));
      if (rows.size >= pruneAt) prune();
    }
    state.invalidate = ctx.invalidate;
    return state;
  };
  return {
    resolve: (toolName, next) => {
      const base = next();
      return base !== undefined && options.active() ? wrap(toolName, base, options.style, rowState) : base;
    },
    refresh: () => {
      for (const ref of rows) {
        const state = ref.deref();
        if (state === undefined) rows.delete(ref);
        else state.invalidate();
      }
    },
  };
}

/** This wrapper's part of pi's row state, kept under a key private to one resolver. */
interface WrapperState {
  /** The underlying renderer's last components, handed back to it as its `lastComponent`. */
  call?: Component;
  result?: Component;
  /** Whether this update draws a framed result below the call, which then owns the frame's bottom padding. */
  resultShown: boolean;
  /** Lines the call slot drew in the current frame; the result slot, drawn after it, reads them. */
  callLines: number;
  /** The row's latest `invalidate`, which redraws it. */
  invalidate(): void;
  /** Facts of the last final result drawn, reused while its content is unchanged (see {@link factsOf}). */
  facts?: ResultFacts;
}

function wrap(
  toolName: string,
  base: ToolRenderers,
  style: () => CollapseStyle,
  rowState: (ctx: RenderContext) => WrapperState,
): ToolRenderers {
  const baseShell = base.renderShell === 'self';
  const baseCall = base.renderCall;
  const baseResult = base.renderResult;

  const renderCall: RenderCall = (args, theme, ctx) => {
    const state = rowState(ctx);
    // The underlying renderer always runs, even when its output is not shown, so its own state (timers, caches) stays current.
    const inner = safely(() => baseCall?.(args, theme, { ...ctx, lastComponent: state.call }));
    state.call = inner;
    state.resultShown = false;
    if (isMinimal(style(), ctx)) return statusBox(new Line(minimalCall(toolName, args, theme)), theme, ctx);
    const call = inner ?? new Text(formatCall(toolName, args, theme, ctx.expanded), 0, 0);
    return baseShell ? call : new CallSlot(call, state, theme, ctx);
  };

  const renderResult: RenderResult = (result, renderOptions, theme, ctx) => {
    const state = rowState(ctx);
    const inner = safely(() => baseResult?.(result, renderOptions, theme, { ...ctx, lastComponent: state.result }));
    state.result = inner;
    if (isMinimal(style(), ctx))
      return renderOptions.isPartial
        ? new Container()
        : statusBox(summaryLine(factsOf(result, renderOptions.isPartial, state), theme, ctx), theme, ctx);
    const content =
      inner ?? fallbackResult(factsOf(result, renderOptions.isPartial, state), renderOptions.expanded, ctx.showImages, theme, ctx);
    if (!content) return new Container();
    if (baseShell) return content;
    state.resultShown = true;
    return new ResultSlot(content, state, theme, ctx);
  };

  return { renderShell: 'self', renderCall, renderResult };
}

/** Whether the row shows the minimal view instead of pi's own: a collapsed row in the `minimal` style. */
function isMinimal(style: CollapseStyle, ctx: RenderContext): boolean {
  return style === 'minimal' && !ctx.expanded;
}

/** The row's status color, as pi's default shell paints it. */
function statusPaint(theme: Theme, ctx: RenderContext): (text: string) => string {
  const token = ctx.isPartial ? 'toolPendingBg' : ctx.isError ? 'toolErrorBg' : 'toolSuccessBg';
  return (text) => theme.bg(token, text);
}

/** `content` on the row's status color, padded horizontally by `outputPad`, without pi's blank lines above and below. */
function statusBox(content: Component, theme: Theme, ctx: RenderContext, paint = statusPaint(theme, ctx)): Box {
  const box = new Box(ctx.outputPad, 0, paint);
  box.addChild(content);
  return box;
}

/** pi drops a renderer that throws and draws its fallback; this does the same inside the wrapper. */
function safely(render: () => Component | undefined): Component | undefined {
  try {
    return render();
  } catch {
    return undefined;
  }
}

/** pi's default shell: a box in the row's status color, padded by `outputPad`, with a blank line above and below. */
abstract class FrameSlot implements Component {
  protected readonly box: Box;
  private readonly paint: (text: string) => string;
  constructor(content: Component, theme: Theme, ctx: RenderContext) {
    this.paint = statusPaint(theme, ctx);
    this.box = statusBox(content, theme, ctx, this.paint);
  }
  protected pad(width: number): string {
    return this.paint(' '.repeat(width));
  }
  abstract render(width: number): string[];
  protected abstract top(): number;
  handleMouse(event: MouseEvent) {
    return this.box.handleMouse?.({ ...event, y: event.y - this.top() });
  }
  invalidate(): void {
    this.box.invalidate();
  }
}

/** The call part of the frame: the top padding, and the bottom padding unless a result follows. */
class CallSlot extends FrameSlot {
  private readonly state: WrapperState;
  constructor(content: Component, state: WrapperState, theme: Theme, ctx: RenderContext) {
    super(content, theme, ctx);
    this.state = state;
  }
  render(width: number): string[] {
    const lines = this.box.render(width);
    this.state.callLines = lines.length;
    if (lines.length === 0) return [];
    return [this.pad(width), ...lines, ...(this.state.resultShown ? [] : [this.pad(width)])];
  }
  protected top(): number {
    return 1;
  }
}

/** The result part of the frame: the bottom padding, and the top padding when the call drew nothing. */
class ResultSlot extends FrameSlot {
  private readonly state: WrapperState;
  constructor(content: Component, state: WrapperState, theme: Theme, ctx: RenderContext) {
    super(content, theme, ctx);
    this.state = state;
  }
  render(width: number): string[] {
    const lines = this.box.render(width);
    const callDrawn = this.state.callLines > 0;
    if (lines.length === 0) return callDrawn ? [this.pad(width)] : [];
    return [...(callDrawn ? [] : [this.pad(width)]), ...lines, this.pad(width)];
  }
  protected top(): number {
    return this.state.callLines > 0 ? 0 : 1;
  }
}

/** Plain text and the function that styles it, or the part of it that fits. */
interface Segment {
  readonly text: string;
  readonly style: (text: string) => string;
}

const ELLIPSIS = '...';

/**
 * One line of segments, truncated to the width instead of wrapped. The plain text is cut before it is styled, so
 * the line holds no full reset that would clear the background of the box around it.
 */
class Line implements Component {
  private readonly segments: readonly Segment[];
  constructor(segments: readonly Segment[]) {
    this.segments = segments;
  }
  render(width: number): string[] {
    const total = this.segments.reduce((sum, segment) => sum + visibleWidth(segment.text), 0);
    if (total <= width) return [this.segments.map((segment) => segment.style(segment.text)).join('')];
    const ellipsis = ELLIPSIS.slice(0, Math.max(0, width));
    let room = width - ellipsis.length;
    let line = '';
    for (const segment of this.segments) {
      if (room <= 0) break;
      const cut = sliceByColumn(segment.text, 0, room, true);
      if (cut !== '') line += segment.style(cut);
      room -= visibleWidth(cut);
      if (cut !== segment.text) break;
    }
    return [line + ellipsis];
  }
  invalidate(): void {}
}

// Whitespace and the control characters `singleLine` removes, except the escape sequence introducers, so a sequence after the run is matched as a whole.
const LEADING_BLANK = /[\s\u0000-\u001a\u001c-\u001f\u007f-\u008f\u0091-\u0097\u0099\u009a\u009c]+/y;
const INTRODUCERS = /[\u001b\u0090\u0098\u009b\u009d-\u009f]/g;
const ESCAPE_SCAN_CHARS = PREVIEW_RAW_CHARS;
const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x9c;
const CSI = 0x9b;
const OSC = 0x9d;
const C1_STRING_INTRODUCERS: ReadonlySet<number> = new Set([0x90, 0x98, OSC, 0x9e, 0x9f]);
// The 7-bit forms `ESC Fe` of the C1 introducers above: the C1 code is the final byte plus 0x40.
const C1_OFFSET = 0x40;

/** The minimal call line: the tool's name, then `: ` and the preview of its main argument when there is one. */
function minimalCall(toolName: string, args: unknown, theme: Theme): Segment[] {
  const title = (text: string) => theme.fg('toolTitle', `${theme.bold(text.slice(0, toolName.length))}${text.slice(toolName.length)}`);
  const preview = argumentPreview(toolName, args);
  if (preview === undefined) return [{ text: toolName, style: title }];
  return [
    { text: `${toolName}:`, style: title },
    { text: ' ', style: unstyled },
    { text: preview, style: (text) => theme.fg('muted', text) },
  ];
}

const unstyled = (text: string): string => text;

/** The call's main argument as one bounded, sanitized line, or undefined when no argument qualifies. */
function argumentPreview(toolName: string, args: unknown): string | undefined {
  if (!isPlainObject(args)) return undefined;
  const key = Object.hasOwn(PREVIEW_KEYS, toolName) ? PREVIEW_KEYS[toolName as keyof typeof PREVIEW_KEYS] : undefined;
  let preview = key === undefined ? undefined : sanitizeArgument(args[key]);
  if (preview !== undefined && PATH_SCOPED_TOOLS.has(toolName)) {
    const path = sanitizeArgument(args.path);
    if (path !== undefined) preview = `${preview} in ${path}`;
  }
  if (preview === undefined) {
    for (const name in args) {
      if (!Object.hasOwn(args, name)) continue;
      preview = sanitizeArgument(args[name]);
      if (preview !== undefined) break;
    }
  }
  if (preview === undefined) return undefined;
  return preview.length > PREVIEW_CHARS ? `${preview.slice(0, PREVIEW_CHARS - 3)}...` : preview;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeArgument(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const start = visibleStart(value);
  if (start === value.length) return undefined;
  const text = singleLine(stripSequences(value.slice(start, start + PREVIEW_RAW_CHARS)));
  return text === '' ? undefined : text;
}

/**
 * The index of the first character that sanitizing keeps. The leading blank, control and escape prefix is
 * skipped before the raw cap applies, so a padded argument still qualifies; the scan stops at the first kept
 * character. An escape sequence's end is looked for only within `ESCAPE_SCAN_CHARS`, so an unterminated one
 * in a large or streaming argument is not scanned to its end on every render. A sequence that does not end
 * within that window makes the whole argument count as blank, so none of its payload is shown.
 */
function visibleStart(text: string): number {
  let index = 0;
  while (index < text.length) {
    if (isIntroducer(text.charCodeAt(index))) {
      const end = sequenceEnd(text, index, Math.min(text.length, index + ESCAPE_SCAN_CHARS));
      if (end === undefined) return text.length;
      index = end;
      continue;
    }
    LEADING_BLANK.lastIndex = index;
    if (!LEADING_BLANK.test(text)) break;
    index = LEADING_BLANK.lastIndex;
  }
  return index;
}

/**
 * Removes the complete escape sequences in `text` and cuts it at the first sequence that does not end within
 * it, so no payload of a sequence that is unterminated, or terminated beyond the raw slice, is shown.
 */
function stripSequences(text: string): string {
  let kept = '';
  let from = 0;
  INTRODUCERS.lastIndex = 0;
  for (let match = INTRODUCERS.exec(text); match !== null; match = INTRODUCERS.exec(text)) {
    kept += text.slice(from, match.index);
    const end = sequenceEnd(text, match.index, text.length);
    if (end === undefined) return kept;
    from = end;
    INTRODUCERS.lastIndex = end;
  }
  return kept + text.slice(from);
}

/**
 * The index just past the ECMA-48 escape sequence that starts at `index`, or undefined when it does not end
 * before `limit`. A control string ends only at ST (or BEL for OSC), a CSI only at its final byte.
 */
function sequenceEnd(text: string, index: number, limit: number): number | undefined {
  let code = text.charCodeAt(index);
  let at = index + 1;
  if (code === ESC) {
    const c1 = text.charCodeAt(at) + C1_OFFSET;
    if (at < limit && (c1 === CSI || C1_STRING_INTRODUCERS.has(c1))) {
      code = c1;
      at++;
    } else {
      at = skip(text, at, limit, 0x20, 0x2f);
      return at < limit && inRange(text.charCodeAt(at), 0x30, 0x7e) ? at + 1 : undefined;
    }
  }
  if (code === CSI) {
    at = skip(text, skip(text, at, limit, 0x30, 0x3f), limit, 0x20, 0x2f);
    return at < limit && inRange(text.charCodeAt(at), 0x40, 0x7e) ? at + 1 : undefined;
  }
  for (; at < limit; at++) {
    const char = text.charCodeAt(at);
    if (char === ST || (char === BEL && code === OSC)) return at + 1;
    if (char === ESC && at + 1 < limit && text.charCodeAt(at + 1) === 0x5c) return at + 2;
  }
  return undefined;
}

function skip(text: string, at: number, limit: number, low: number, high: number): number {
  while (at < limit && inRange(text.charCodeAt(at), low, high)) at++;
  return at;
}

const isIntroducer = (code: number): boolean => code === ESC || code === CSI || C1_STRING_INTRODUCERS.has(code);

const inRange = (code: number, low: number, high: number): boolean => code >= low && code <= high;

function summaryLine(facts: ResultFacts, theme: Theme, ctx: RenderContext): Component {
  const { summaryLines: lines, images: imageBlocks } = facts;
  const images = imageBlocks.length;
  const status = ctx.isError ? '✗' : '✓';
  const parts = [plural(lines, 'line')];
  if (images > 0) parts.push(plural(images, 'image'));
  if (ctx.durationMs !== undefined) parts.push(formatDuration(ctx.durationMs));
  const hint = ctx.keyHint('app.tools.expand', 'to expand');
  const hintText = stripAnsi(hint);
  const muted = (text: string) => theme.fg('muted', text);
  return new Line([
    { text: status, style: (text) => theme.fg(ctx.isError ? 'error' : 'success', text) },
    { text: ' ', style: unstyled },
    { text: `${parts.join(' · ')} ·`, style: muted },
    { text: ' ', style: unstyled },
    // The host styles the hint; a cut hint is drawn plain in muted, since its styling cannot be cut with it.
    { text: hintText, style: (text) => (text === hintText ? hint : muted(text)) },
  ]);
}

/** The number of lines in `text`, counted without splitting it, which can be large. */
function lineCount(text: string): number {
  let count = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

type ContentBlock = ToolResult['content'][number];
type ImageBlock = Extract<ContentBlock, { type: 'image' }>;

/** What the summary and the generic output need of a result, derived once from its content. */
interface ResultFacts {
  content: ToolResult['content'];
  /** Per block, the block and the fields the facts were derived from. */
  blocks: BlockKey[];
  /** The text as pi displays it: escape sequences, control characters (C0 but tab and newline, DEL, C1) and carriage returns removed. */
  text: string;
  /** Lines of `text` as the generic output splits it, and as the summary counts them, without a final line break. */
  textLines: number;
  summaryLines: number;
  images: ImageBlock[];
}

/** A block and every field of it the renderer reads. */
interface BlockKey {
  block: ContentBlock;
  type: string;
  text: unknown;
  data: unknown;
  mimeType: unknown;
}

function blockKey(block: ContentBlock): BlockKey {
  const fields = block as { type: string; text?: unknown; data?: unknown; mimeType?: unknown };
  return { block, type: fields.type, text: fields.text, data: fields.data, mimeType: fields.mimeType };
}

function sameBlock(key: BlockKey, block: ContentBlock): boolean {
  const fields = block as { type: string; text?: unknown; data?: unknown; mimeType?: unknown };
  return (
    key.block === block &&
    key.type === fields.type &&
    key.text === fields.text &&
    key.data === fields.data &&
    key.mimeType === fields.mimeType
  );
}

/** Whether `facts` were derived from `content` as it is now; an index loop, so no callback runs per block. */
function sameContent(facts: ResultFacts, content: ToolResult['content']): boolean {
  if (facts.content !== content || facts.blocks.length !== content.length) return false;
  for (let i = 0; i < content.length; i++) if (!sameBlock(facts.blocks[i], content[i])) return false;
  return true;
}

/**
 * The facts of `result`. Pi redraws a row with a fresh result wrapper around the same content array, and a tool can
 * change that array or its blocks in place, so a final result's facts are reused only while the array and each
 * block, and each field of it the renderer reads, are unchanged; a partial result's are derived on every render.
 */
function factsOf(result: ToolResult, isPartial: boolean, state: WrapperState): ResultFacts {
  const content = result.content;
  if (!isPartial && state.facts !== undefined && sameContent(state.facts, content)) return state.facts;
  const blocks: BlockKey[] = [];
  const texts: string[] = [];
  const images: ImageBlock[] = [];
  content.forEach((block) => {
    blocks.push(blockKey(block));
    if (block.type === 'text') {
      texts.push(stripControlCharsByLine(stripAnsi(block.text || '').replace(INTERLINEAR_ANNOTATIONS, ''), { keepTabs: true }));
    } else if (block.type === 'image') images.push(block);
  });
  const text = texts.join('\n');
  const textLines = text === '' ? 0 : lineCount(text);
  const summaryLines = textLines > 0 && text.endsWith('\n') ? textLines - 1 : textLines;
  const facts: ResultFacts = { content, blocks, text, textLines, summaryLines, images };
  state.facts = isPartial ? undefined : facts;
  return facts;
}

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`;
}

/** pi's generic call header, for a tool without a call renderer. */
function formatCall(toolName: string, args: unknown, theme: Theme, expanded: boolean): string {
  const header = theme.fg('toolTitle', theme.bold(toolName));
  if (args === null || args === undefined) return header;
  const entries: [string, unknown][] = typeof args === 'object' && !Array.isArray(args) ? Object.entries(args) : [['args', args]];
  if (entries.length === 0) return header;
  if (expanded) {
    const lines = entries.map(([key, value]) => {
      const text = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
      return `  ${singleLine(key)}: ${stripControlCharsByLine(text.replace(/\t/g, '   ')).split('\n').join('\n    ')}`;
    });
    return `${header}\n${theme.fg('muted', lines.join('\n'))}`;
  }
  const pairs = entries.map(([key, value]) => `${singleLine(key)}=${stripControlChars(JSON.stringify(value) ?? String(value))}`).join(' ');
  const preview = pairs.length > COLLAPSED_ARGS_CHARS ? `${pairs.slice(0, COLLAPSED_ARGS_CHARS - 3)}...` : pairs;
  return `${header} ${theme.fg('muted', preview)}`;
}

/** pi's generic output, for a tool without a result renderer. */
function fallbackResult(
  facts: ResultFacts,
  expanded: boolean,
  showImages: boolean,
  theme: Theme,
  ctx: RenderContext,
): Component | undefined {
  const { text, textLines, images } = facts;
  const hidden = images.length > 0 && (!getCapabilities().images || !showImages) ? images : [];
  const total = textLines + hidden.length;
  if (total === 0) return undefined;
  const indicator = (index: number) => {
    const image = hidden[index];
    const mimeType = image.mimeType ?? 'image/unknown';
    const dims =
      image.data && image.mimeType
        ? (getImageDimensions(image.data.slice(0, IMAGE_DIMENSION_BASE64_CHARS), image.mimeType) ?? undefined)
        : undefined;
    return imageFallback(singleLine(mimeType), dims);
  };
  const muted = (text: string) => theme.fg('muted', text);
  const expandHint = () => `${ctx.keyHint('app.tools.expand', 'to expand')}${muted(')')}`;
  if (expanded) {
    const lines = [...(textLines > 0 ? text.split('\n') : []), ...hidden.map((_, index) => indicator(index))];
    return new Text(lines.map((line) => theme.fg('toolOutput', line)).join('\n'), 0, 0);
  }
  const { lines, cut } = previewLines(text, textLines, indicator, total);
  const remaining = total - lines.length;
  let output = lines.map((line) => theme.fg('toolOutput', line)).join('\n');
  if (remaining > 0) output += `${muted(`\n... (${remaining} more lines,`)} ${expandHint()}`;
  else if (cut) output += `${muted('\n... (preview truncated,')} ${expandHint()}`;
  return new Text(output, 0, 0);
}

/**
 * The collapsed preview: at most FALLBACK_PREVIEW_LINES lines holding at most MAX_COLLAPSED_PREVIEW_CHARS characters,
 * line breaks included, the last line cut when the budget ends within it (`cut`). Text lines are taken without
 * splitting the whole text, and an image's indicator line, which reads its dimensions, is built only when shown.
 */
function previewLines(
  text: string,
  textLines: number,
  indicator: (index: number) => string,
  total: number,
): { lines: string[]; cut: boolean } {
  const lines: string[] = [];
  let budget = MAX_COLLAPSED_PREVIEW_CHARS;
  let from = 0;
  for (let index = 0; index < Math.min(total, FALLBACK_PREVIEW_LINES); index++) {
    if (index > 0) {
      // The line break before this line, and at least one character of it, must fit.
      if (budget < 2) break;
      budget--;
    }
    let line: string;
    if (index < textLines) {
      const end = text.indexOf('\n', from);
      const lineEnd = end === -1 ? text.length : end;
      line = text.slice(from, Math.min(lineEnd, from + budget + 1));
      from = lineEnd + 1;
    } else line = indicator(index - textLines);
    if (line.length > budget) {
      lines.push(cutToUnits(line, budget));
      return { lines, cut: true };
    }
    lines.push(line);
    budget -= line.length;
  }
  return { lines, cut: false };
}

/** The first `max` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
function cutToUnits(text: string, max: number): string {
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}
