import { getMarkdownTheme, type MessageRenderer, type Theme } from '@earendil-works/pi-coding-agent';
import { Container, Markdown, Text, type Component } from '@earendil-works/pi-tui';
import { DESCRIPTION_BYTES, fitSingleLine, formatUsage, MAX_OUTPUT_BYTES, TYPE_BYTES, type RunStatus } from '../output.ts';
import { stripAnsi, stripDisallowedHyperlinks } from '../../../lib/terminal.ts';
import { MAX_ACTIVITY_LINES } from '../transcript.ts';
import type { AgentToolDetails } from '../tools.ts';
import { formatDuration } from '../../../lib/format.ts';
import { compactCount, displayText, singleLine } from './format.ts';

const COLLAPSED_RESULT_LINES = 5;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'stopped', 'interrupted']);

type RenderTheme = Pick<Theme, 'fg' | 'bold'>;

export interface AgentCallArgs {
  description?: unknown;
  subagent_type?: unknown;
  run_in_background?: unknown;
}

export interface AgentResultInput {
  /** Absent before the first update and on errors raised before a run started. */
  details: AgentToolDetails | undefined;
  /** The model-facing result text. */
  text: string;
  /** An object that stays the same across renders of the result `text` was read from; previews of results without details are cached by it. */
  source?: object;
  isPartial: boolean;
  expanded: boolean;
  viewerHint: string;
  now: number;
  /**
   * The call can return while its foreground run is still active, as `SendMessage` does when it steers a running
   * agent; that final result shows its text instead of the run's progress.
   */
  returnsWhileActive?: boolean;
}

const nonEmpty = (value: unknown): string | undefined => {
  const text = typeof value === 'string' ? singleLine(value) : '';
  return text === '' ? undefined : text;
};

/** `Agent explore · Find auth code · background` */
export function renderAgentCallText(args: AgentCallArgs, theme: RenderTheme): string {
  const separator = theme.fg('dim', ' · ');
  const type = nonEmpty(args.subagent_type) ?? 'general-purpose';
  let text = `${theme.fg('toolTitle', theme.bold('Agent'))} ${theme.fg('accent', type)}`;
  const description = nonEmpty(args.description);
  if (description) text += separator + description;
  if (args.run_in_background === true) text += separator + theme.fg('muted', 'background');
  return text;
}

export function renderAgentCall(args: AgentCallArgs, theme: RenderTheme): Component {
  return new Text(renderAgentCallText(args, theme), 0, 0);
}

function progressLine(details: AgentToolDetails, now: number): string {
  const toolCalls = details.toolCalls ?? 0;
  const parts = [`${toolCalls} tool call${toolCalls === 1 ? '' : 's'}`];
  if (details.startedAt !== undefined) parts.push(formatDuration((details.endedAt ?? now) - details.startedAt));
  parts.push(`↑${compactCount(details.usage.input)} ↓${compactCount(details.usage.output)}`);
  return parts.join(' · ');
}

interface ResultParts {
  head: string[];
  body: string;
  /** The body is the full result, drawn as Markdown. */
  markdownBody: boolean;
}

function runningParts(details: AgentToolDetails | undefined, now: number, theme: RenderTheme): ResultParts {
  if (!details) return { head: [theme.fg('muted', 'Starting…')], body: '', markdownBody: false };
  const activity = (details.activity ?? []).slice(-MAX_ACTIVITY_LINES).map((line) => theme.fg('dim', `  ${singleLine(line)}`));
  const status = details.status === 'queued' ? `${theme.fg('warning', 'queued')} · ` : '';
  return { head: [...activity, theme.fg('muted', status + progressLine(details, now))], body: '', markdownBody: false };
}

/** The first `COLLAPSED_RESULT_LINES` lines of `text`, and a count of the lines left out. */
function collapse(text: string): string {
  let end = -1;
  for (let line = 0; line < COLLAPSED_RESULT_LINES; line++) {
    end = text.indexOf('\n', end + 1);
    if (end === -1) return displayText(text);
  }
  let hidden = 1;
  for (let at = text.indexOf('\n', end + 1); at !== -1; at = text.indexOf('\n', at + 1)) hidden++;
  return `${displayText(text.slice(0, end))}\n… ${hidden} more line${hidden === 1 ? '' : 's'}`;
}

/** Collapsed previews by the details, else the result source, they were drawn for, so that redraws reuse them. */
const previews = new WeakMap<object, { text: string; body: string }>();

function collapsedBody(text: string, key: object | undefined, shown: (text: string) => string = (t) => t): string {
  if (!key) return collapse(shown(text));
  const cached = previews.get(key);
  if (cached && cached.text === text) return cached.body;
  const body = collapse(shown(text));
  previews.set(key, { text, body });
  return body;
}

const XML_ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };
const XML_ENTITY = /&(?:amp|lt|gt);/g;
const decodeXml = (text: string) => text.replace(XML_ENTITY, (entity) => XML_ENTITIES[entity]!);
const ATTRIBUTION_PREFIX = 'Result of agent ';
const FRAME_OPEN = '\n<result>\n';
const FRAME_CLOSE = '\n</result>';
/**
 * The frame opens after at most a headline and the line naming the run, each well under this many code units, so the
 * search for it reads no further and an unframed preview is still collapsed in one scan.
 */
const FRAME_SEARCH_LENGTH = 512;

/**
 * A foreground result (`formatRunResult`) as the child wrote it: the line naming the run and the `<result>` markers
 * removed and the escaping of the framed content undone. Text without that frame is returned unchanged.
 */
function unframeResult(text: string): string {
  const open = text.slice(0, FRAME_SEARCH_LENGTH).indexOf(FRAME_OPEN);
  if (open < 0) return text;
  const start = open + FRAME_OPEN.length;
  // The frame of an empty answer shares its newline between the markers.
  const close = text.lastIndexOf(FRAME_CLOSE);
  if (close < start - 1) return text;
  const lineStart = text.lastIndexOf('\n', open - 1) + 1;
  if (!text.startsWith(ATTRIBUTION_PREFIX, lineStart)) return text;
  return text.slice(0, lineStart) + decodeXml(text.slice(start, Math.max(start, close))) + text.slice(close + FRAME_CLOSE.length);
}

/** Pi's Markdown, drawing only the hyperlinks `hyperlink` in lib/terminal.ts allows: its text is untrusted. */
class UntrustedMarkdown extends Markdown {
  #source: readonly string[] | undefined;
  #filtered: string[] = [];

  constructor(text: string) {
    super(text, 0, 0, getMarkdownTheme());
  }

  override render(width: number): string[] {
    const source = super.render(width);
    if (source !== this.#source) {
      this.#source = source;
      this.#filtered = source.map(stripDisallowedHyperlinks);
    }
    return this.#filtered;
  }
}

function resultParts(input: AgentResultInput, theme: RenderTheme): ResultParts {
  const { details, text, expanded } = input;
  if (input.isPartial) return runningParts(details, input.now, theme);
  if (!details)
    return { head: [], body: theme.fg('error', expanded ? displayText(text) : collapsedBody(text, input.source)), markdownBody: false };
  if (!TERMINAL_STATUSES.has(details.status)) {
    if (!details.background && input.returnsWhileActive) return textParts(input, [], theme);
    if (!details.background) return runningParts(details, input.now, theme);
    const state = details.status === 'queued' ? 'Queued' : 'Running';
    return { head: [theme.fg('muted', `${state} in the background`)], body: '', markdownBody: false };
  }
  const u = details.usage;
  const usage = formatUsage({ turns: details.turns, tokens: u.input + u.output + u.cacheRead + u.cacheWrite, cost: u.cost });
  const completed = details.status === 'completed';
  const status = completed ? theme.fg('success', '✓') : theme.fg('error', `✗ ${details.status}`);
  return textParts(input, [`${status} ${theme.fg('muted', usage)}`], theme);
}

/** The result text with any `formatRunResult` frame removed: Markdown when expanded, a dim preview when collapsed. */
function textParts(input: AgentResultInput, head: string[], theme: RenderTheme): ResultParts {
  if (input.expanded) return { head, body: displayText(unframeResult(input.text)), markdownBody: true };
  return { head, body: theme.fg('dim', collapsedBody(input.text, input.details, unframeResult)), markdownBody: false };
}

export function renderAgentResultText(input: AgentResultInput, theme: RenderTheme): string {
  const parts = resultParts(input, theme);
  return [...parts.head, parts.body, theme.fg('dim', input.viewerHint)].filter((line) => line !== '').join('\n');
}

export function renderAgentResult(input: AgentResultInput, theme: RenderTheme): Component {
  const parts = resultParts(input, theme);
  const container = new Container();
  if (parts.head.length > 0) container.addChild(new Text(parts.head.join('\n'), 0, 0));
  if (parts.body !== '') {
    container.addChild(parts.markdownBody ? new UntrustedMarkdown(parts.body) : new Text(parts.body, 0, 0));
  }
  container.addChild(new Text(theme.fg('dim', input.viewerHint), 0, 0));
  return container;
}

/** Details of a completion notification message: for rendering only, not sent to the model. */
export interface NotificationDetails {
  agentId: string;
  type: string;
  description: string;
  status: RunStatus;
  turns: number;
  tokens: number;
  cost: number;
  sessionFile: string;
}

const RESULT_OPEN = '<result>';
const RESULT_CLOSE = '</result>';

/** Longest notification content parsed, in UTF-16 code units; the writer's notifications are at most this many UTF-8 bytes. */
export const MAX_NOTIFICATION_CONTENT_LENGTH = MAX_OUTPUT_BYTES;
const DETAILS_FALLBACK = 'Subagent notification (details unavailable)';
const RESULT_FALLBACK = '(result unavailable)';

const nonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Restored notification details come from the session file: only the shape the writer produces is drawn. */
function isNotificationDetails(details: unknown): details is NotificationDetails {
  if (details === null || typeof details !== 'object') return false;
  const d = details as Record<string, unknown>;
  return (
    typeof d.agentId === 'string' &&
    typeof d.type === 'string' &&
    typeof d.description === 'string' &&
    typeof d.status === 'string' &&
    TERMINAL_STATUSES.has(d.status) &&
    Number.isSafeInteger(d.turns) &&
    nonNegative(d.turns) &&
    nonNegative(d.tokens) &&
    nonNegative(d.cost)
  );
}

const HEADER_PREFIX_FACTOR = 4;

/**
 * A restored header field on one line within `maxBytes`. Only a prefix of 4x `maxBytes` code units is read, leaving
 * room for escape sequences and whitespace that sanitizing removes, so that a crafted session file cannot make each
 * redraw scan a huge string.
 */
function headerField(text: string, maxBytes: number): string {
  return fitSingleLine(stripAnsi(text.slice(0, HEADER_PREFIX_FACTOR * maxBytes)), maxBytes);
}

/** Decoded `<result>`s of notification messages, so that redraws decode each once. */
const notificationResults = new WeakMap<object, { content: unknown; result: string | undefined }>();

/**
 * The `<result>` of a notification, with the escaping of the notification body undone; `undefined` for content the
 * writer does not produce. Restored content is untrusted, so it is bounded before it is searched, and the delimiters
 * are found with two linear searches rather than a regular expression.
 */
function decodeResult(content: unknown): string | undefined {
  if (typeof content !== 'string' || content.length > MAX_NOTIFICATION_CONTENT_LENGTH) return undefined;
  const open = content.indexOf(RESULT_OPEN);
  if (open === -1) return undefined;
  const start = open + RESULT_OPEN.length;
  const end = content.lastIndexOf(RESULT_CLOSE);
  if (end < start) return undefined;
  return displayText(decodeXml(content.slice(start, end)));
}

function notificationResult(message: { content: unknown }): string | undefined {
  const { content } = message;
  const cached = notificationResults.get(message);
  if (cached && cached.content === content) return cached.result;
  const result = decodeResult(content);
  notificationResults.set(message, { content, result });
  return result;
}

/** Collapsed: `✓ explore · Find auth code · 14 turns`; expanded adds the result and usage. */
export const renderNotificationMessage: MessageRenderer<NotificationDetails> = (message, options, theme) => {
  const details: unknown = message.details;
  if (!isNotificationDetails(details)) return new Text(theme.fg('muted', DETAILS_FALLBACK), 0, 0);
  const separator = theme.fg('dim', ' · ');
  const status = details.status === 'completed' ? theme.fg('success', '✓') : theme.fg('error', `✗ ${details.status}`);
  const turns = `${details.turns} ${details.turns === 1 ? 'turn' : 'turns'}`;
  const type = headerField(details.type, TYPE_BYTES);
  const description = headerField(details.description, DESCRIPTION_BYTES);
  const head = [`${status} ${theme.fg('accent', type)}`, description, theme.fg('muted', turns)].join(separator);
  const container = new Container();
  container.addChild(new Text(head, 0, 0));
  if (options.expanded) {
    const result = notificationResult(message);
    if (result === undefined) container.addChild(new Text(theme.fg('muted', RESULT_FALLBACK), 0, 0));
    else if (result !== '') container.addChild(new Text(result, 0, 0));
    container.addChild(new Text(theme.fg('dim', formatUsage(details)), 0, 0));
  }
  return container;
};
